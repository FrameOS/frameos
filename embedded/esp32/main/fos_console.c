#include "fos_restart.h"
#include "fos_console.h"
#include "fos_heap_walk.h"
#include "fos_qjs_glue.h"

#include <ctype.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "driver/gpio.h"
#include "esp_timer.h"
#include "esp_console.h"
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"

#include "cJSON.h"
/* The ROM's inflater (tinfl), for a usb_api `scenes-deflated` payload. */
#include "miniz.h"
#include "fos_assets.h"
#include "fos_assets_flash.h"
#include "fos_assets_sd.h"
#include "fos_emdx.h"
#include "fos_mdc.h"
#include "fos_frontlight.h"
#include "fos_battery.h"
#include "fos_board.h"
#include "fos_buttons.h"
#include "fos_buzzer.h"
#include "fos_charger.h"
#include "fos_codec.h"
#include "fos_gauge.h"
#include "fos_climate.h"
#include "fos_imu.h"
#include "fos_motion.h"
#include "fos_rotation.h"
#include "fos_touch.h"
#include "lcd_qspi_amoled.h"
#include "epd_3in97_ssd2677.h"
#include "fos_bt.h"
#include "lcd_st7701s_rgb.h"
#include "esp_private/esp_clk.h"
#include "fos_client.h"
#include "fos_i2c.h"
#include "fos_led.h"
#include "fos_rtc.h"
#include "fos_cloud.h"
#include "usb_disk_panel.h"
#include "fos_audio_player.h"
#include "fos_config.h"
#include "fos_settings_table.h"
#include "fos_console_line.h"
#include "fos_events.h"
#include "fos_usb_pads.h"
#include "fos_usj_attach.h"
#include "fos_framebuffer.h"
#include "fos_http.h"
#include "fos_mem.h"
#include "fos_mic.h"
#include "fos_voice.h"
#include "fos_upload_limits.h"
#include "fos_ota.h"
#include "fos_scene_state.h"
#include "fos_scenes.h"
#include "fos_state_fs.h"
#include "fos_wifi.h"
#include "fos_netguard.h"
#include "fos_tz.h"
#include "frameos_display.h"
#include "frameos_nim.h"

static const char *TAG = "fos_console";

/* Console channels. Boards bring the USB-C connector to different places:
 * the chip's own USB-Serial/JTAG device (XIAO ESP32-S3: "USB JTAG/serial
 * debug unit"), a USB-UART bridge on UART0 (Seeed reTerminal E10xx: CH340,
 * the S3's USB pins are not wired at all), or both over one cable (Waveshare
 * PhotoPainter 13.3": CH343 + JTAG). One image has to answer on whichever
 * port the host can see, so sdkconfig.defaults makes UART0 the primary
 * console with USB-Serial/JTAG as the secondary. Output needs no routing:
 * stdout is ESP-IDF's console VFS, which writes every byte to the primary
 * and mirrors it to the secondary, so the prompt, command replies and logs
 * reach both ports. Input is read straight from each driver — never stdin —
 * so a raw usb_api payload arrives untranslated on the channel that sent
 * the command. Older single-console configs (the QEMU profile: UART only)
 * still build; the channel list just shrinks. */
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG || CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG
#define FOS_CONSOLE_HAS_USB_SERIAL_JTAG 1
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#else
#define FOS_CONSOLE_HAS_USB_SERIAL_JTAG 0
#endif
#if CONFIG_ESP_CONSOLE_UART
#define FOS_CONSOLE_HAS_UART 1
#define FOS_CONSOLE_UART_NUM CONFIG_ESP_CONSOLE_UART_NUM
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "soc/uart_pins.h"
#else
#define FOS_CONSOLE_HAS_UART 0
#endif
#if !FOS_CONSOLE_HAS_USB_SERIAL_JTAG && !FOS_CONSOLE_HAS_UART
#error "fos_console needs a UART or USB-Serial/JTAG console (CONFIG_ESP_CONSOLE_*)"
#endif
/* The ESP32-S31's USB OTG port as a CDC-ACM device (fos_usb_cdc.h): the
 * ESP-Mosaico's USB-C. stdout is mirrored to it there. */
#include "fos_usb_cdc.h"
#define FOS_CONSOLE_HAS_USB_CDC FOS_USB_CDC

typedef enum {
    FOS_CONSOLE_CHANNEL_NONE = 0,
    FOS_CONSOLE_CHANNEL_UART,
    FOS_CONSOLE_CHANNEL_USB_SERIAL_JTAG,
    FOS_CONSOLE_CHANNEL_USB_CDC,
} fos_console_channel_t;

/* The channel whose command is executing right now (commands run on the
 * console task, one at a time), so usb_api payload reads follow it. */
static fos_console_channel_t s_active_channel = FOS_CONSOLE_CHANNEL_NONE;
/* The command running ended on CR (a terminal's or a script's "\r\n"), and
 * the first byte read after it, when usb_api_ready read one that was not the
 * LF it looked for (-1: none). */
static bool s_line_cr = false;
static int s_payload_first = -1;

/* Up to len bytes from one channel, waiting at most ticks for the first;
 * returns the count, 0 on timeout, -1 for a channel this build lacks. */
static int console_channel_read(fos_console_channel_t channel, uint8_t *buf, size_t len, TickType_t ticks)
{
    switch (channel) {
#if FOS_CONSOLE_HAS_UART
    case FOS_CONSOLE_CHANNEL_UART:
        return uart_read_bytes(FOS_CONSOLE_UART_NUM, buf, (uint32_t)len, ticks);
#endif
#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
    case FOS_CONSOLE_CHANNEL_USB_SERIAL_JTAG:
        return usb_serial_jtag_read_bytes(buf, (uint32_t)len, ticks);
#endif
#if FOS_CONSOLE_HAS_USB_CDC
    case FOS_CONSOLE_CHANNEL_USB_CDC:
        return fos_usb_cdc_read(buf, len, ticks);
#endif
    default:
        return -1;
    }
}

#if CONFIG_ESPTOOLPY_FLASHSIZE_32MB
#define FOS_USB_API_MAX_UPLOAD (4 * 1024 * 1024)
#else
#define FOS_USB_API_MAX_UPLOAD (512 * 1024)
#endif
#define FOS_USB_API_MAX_SCENE_ID 256
#define FOS_USB_API_RAW_CHUNK 384
#define FOS_USB_API_PAYLOAD_READ_CHUNK 2048
#define FOS_CONSOLE_MAX_CMDLINE_LENGTH 512
/* The classic ESP32's internal RAM is short (fos_client.c,
 * CLIENT_TASK_STACK_BYTES). */
#if CONFIG_IDF_TARGET_ESP32
#define FOS_CONSOLE_TASK_STACK_SIZE 4096
#else
#define FOS_CONSOLE_TASK_STACK_SIZE 8192
#endif
/* Idle priority of the console task, and the one it climbs to while a
 * usb_api payload is on the wire. The render task runs at 5 (fos_client.c);
 * at 2 the console lost the CPU for whole renders on the single-core C3 and
 * the UART's 8 KB ring (0.7 s at 115200 baud, with no RTS/CTS on a CH340
 * bridge to push back) overflowed. Above the render task, the ring is
 * drained the moment the ISR posts; the task blocks on the driver between
 * bytes, so nothing else starves. */
#define FOS_CONSOLE_TASK_PRIORITY 2
#define FOS_CONSOLE_PAYLOAD_PRIORITY 6

static const char *USB_API_OK = "__FRAMEOS_USB_OK__";
static const char *USB_API_ERROR = "__FRAMEOS_USB_ERROR__";
static const char *USB_API_READY = "__FRAMEOS_USB_READY__";
static const char *USB_API_PROGRESS = "__FRAMEOS_USB_PROGRESS__";
static const char *USB_API_BEGIN = "__FRAMEOS_USB_BEGIN__";
static const char *USB_API_END = "__FRAMEOS_USB_END__";

static const char *auth_mode_name(wifi_auth_mode_t authmode)
{
    switch (authmode) {
        case WIFI_AUTH_OPEN:
            return "open";
        case WIFI_AUTH_WEP:
            return "wep";
        case WIFI_AUTH_WPA_PSK:
            return "wpa";
        case WIFI_AUTH_WPA2_PSK:
            return "wpa2";
        case WIFI_AUTH_WPA_WPA2_PSK:
            return "wpa/wpa2";
        case WIFI_AUTH_WPA3_PSK:
            return "wpa3";
        case WIFI_AUTH_WPA2_WPA3_PSK:
            return "wpa2/wpa3";
        default:
            return "other";
    }
}

/* A backend on a cloud frame takes its content: fos_cloud.c refuses the
 * cloud's scenes, settings and schedule (`backend_managed`) until it is
 * cleared. Said where a backend gets set and in `status`, so a bench setup
 * is not left that way by accident. */
static void print_backend_owns_cloud_frame(void)
{
    printf("note:        a backend is set, so FrameOS Cloud cannot change this frame's scenes or settings.\n"
           "             To hand it back: set backend \"\", set api_key \"\", set frame_id 0, restart\n");
}

static int cmd_status(int argc, char **argv)
{
    fos_config_t *config = fos_config();
    char pins[FOS_STR_LEN];
    char sd_pins[FOS_STR_LEN];
    fos_config_format_pins(&config->pins, pins, sizeof(pins));
    fos_config_format_assets_sd_pins(&config->assets_sd, sd_pins, sizeof(sd_pins));
    printf("frame_id:    %lu\n", (unsigned long)config->frame_id);
    printf("wifi:        ssid=\"%s\" state=%d ip=%s rssi=%d\n",
           config->wifi_ssid, (int)fos_wifi_state(), fos_wifi_ip(), fos_wifi_rssi());
    printf("backend:     %s\n", config->backend_url[0] ? config->backend_url : "(unset)");
    /* Never print the claim token, access token, or device key. */
    printf("cloud:       %s url=%s claim_token=%s%s%s ws=%s\n",
           fos_cloud_state_name(),
           config->cloud_url[0] ? config->cloud_url : "(unset)",
           config->claim_token[0] ? "(set)" : "(none)",
           fos_cloud_frame_id()[0] ? " frame=" : "",
           fos_cloud_frame_id(),
           fos_cloud_ws_connected() ? "connected" : "off");
    if (config->backend_url[0] && fos_cloud_state() == FOS_CLOUD_ENROLLED) {
        print_backend_owns_cloud_frame();
    }
    /* The ws_url override, when one is set. It is NOT secret, and it is the
     * one input that decides where the management socket dials — a leftover
     * dev value (ws://localhost:3100/...) makes every attempt fail with an
     * instant TCP reset while enrollment over cloud_url keeps working, which
     * reads as a network fault. Printing it here turns that into a glance.
     * Clear it with `set cloud_wsurl ""`. */
    if (fos_cloud_ws_url()[0]) {
        printf("cloud_ws_url: %s (override; clear with: set cloud_wsurl \"\")\n",
               fos_cloud_ws_url());
    }
    if (fos_cloud_last_error()[0]) {
        printf("cloud_error: %s\n", fos_cloud_last_error());
    }
    /* Whether scene HTTP can currently reach the LAN. Worth a line of its own:
     * when the deny is on, a scene calling a local API fails with a message
     * that looks like a network fault, and this is where that gets explained. */
    printf("net_policy:  scene HTTP to private addresses %s%s\n",
           fos_netguard_policy_active() ? "BLOCKED (cloud-managed or cloud-pushed scenes)" : "allowed",
           config->allow_local_network ? " [allow_local_network=1]" : "");
    printf("hostname:    %s\n", config->hostname[0] ? config->hostname : "(unset)");
    printf("https:       %s port=%u cert=%s key=%s server=%s\n",
           config->tls_enable ? "enabled" : "disabled",
           (unsigned)config->tls_port,
           config->tls_server_cert[0] ? "yes" : "no",
           config->tls_server_key[0] ? "yes" : "no",
           fos_http_https_state());
    printf("admin_auth:  %s user=%s\n",
           (config->admin_auth_enabled && config->admin_user[0] && config->admin_pass[0]) ? "enabled" : "disabled",
           config->admin_user[0] ? config->admin_user : "(unset)");
    /* The provisioning AP's passphrase: the panel shows it, and this is the
     * other place to read it from (a headless board, or a panel that cannot
     * be seen). Minted on first use, so a fresh device says so. */
    printf("ap_psk:      %s\n", config->ap_psk[0] ? config->ap_psk : "(minted when the setup network first starts)");
    printf("hardware:    %s\n", config->hardware_preset[0] ? config->hardware_preset : "(custom)");
    printf("panel:       %s (%dx%d)\n", config->panel, fos_display_width(), fos_display_height());
    if (fos_display_usb_disk() || config->emdx_host[0]) {
        /* The EMDX on the network (fos_emdx.h); its PIN said only as set. */
        static const char *const standby[] = {"keep", "off", "on"};
        fos_emdx_status_t display;
        printf("emdx:        %s pin=%s standby=%s pictures=%s\n", config->emdx_host[0] ? config->emdx_host : "(none)",
               config->emdx_pin[0] ? "set" : "(none)", standby[config->emdx_standby < 3 ? config->emdx_standby : 0],
               config->picture_via == FOS_PICTURE_VIA_NETWORK ? "network" : "usb");
        if (fos_emdx_status(&display)) {
            printf("emdx_status: %s %s %s battery=%d%%%s network_standby=%s source=%s (%lus ago)\n", display.name,
                   display.serial, display.software, display.battery, display.plugged_in ? " charging" : "",
                   display.network_standby == 1 ? "on" : display.network_standby == 0 ? "off" : "?",
                   display.content_source == FOS_MDC_SOURCE_PHONE ? "phone"
                   : display.content_source == FOS_MDC_SOURCE_USB ? "usb"
                                                                   : "?",
                   (unsigned long)(esp_timer_get_time() / 1000000 - display.read_at_s));
        }
    }
    printf("pins:        %s\n", pins);
    if (config->gpio_button_count > 0) {
        printf("buttons:     ");
        for (size_t i = 0; i < config->gpio_button_count; i++) {
            printf("%s%d:%s", i ? "," : "", config->gpio_buttons[i].pin,
                   config->gpio_buttons[i].label);
        }
        printf("\n");
    } else {
        printf("buttons:     (none configured)\n");
    }
    {
        /* The board's own keys on its IO expander (fos_board_expander_keys). */
        fos_board_key_t keys[4];
        size_t key_count = fos_board_expander_keys(config->hardware_preset, keys, 4);
        for (size_t i = 0; i < key_count; i++) {
            printf("%s%s (IO expander P%d)", i ? ", " : "board_keys:  ", keys[i].label, keys[i].pin);
        }
        if (key_count) printf("\n");
    }
    printf("render_mode: %s\n", config->render_mode == FOS_RENDER_LOCAL ? "local" : "remote");
    printf("rotate:      %u\n", (unsigned)config->rotate);
    printf("scaling_mode: %s\n", config->scaling_mode);
    printf("render_scale: %g%s\n", config->render_scale_milli / 1000.0,
           config->render_scale_milli == 0 ? " (automatic)" : "");
    /* The frame page behind the gear of the settings on the screen; the
     * unlock is this console's own, no plane sets it. */
    printf("frame_page:  %s (frame_settings_on_screen=%d settings_unlock=%d)\n",
           fos_config_frame_page_offered() ? "offered" : "off", config->frame_settings_on_screen ? 1 : 0,
           config->settings_unlock ? 1 : 0);
    printf("time_zone:   %s\n", config->time_zone[0] ? config->time_zone : "(UTC)");
    printf("tz_data:     %s\n", !config->time_zone[0] ? "UTC0"
                                  : fos_tz_slice_missing() ? "(no slice yet; fetched from tz.frameos.net when online)"
                                  : (getenv("TZ") ? getenv("TZ") : "?"));
    printf("send_logs:   %d\n", (int)config->server_send_logs);
    printf("debug:       %d\n", (int)config->debug_logging);
    printf("assets:      path=%s sd=%d mounted=%d pins=%s freq=%lu kHz autoformat=%d\n",
           config->assets_path, (int)config->assets_sd.enabled,
           (int)fos_assets_sd_mounted(), sd_pins,
           (unsigned long)config->assets_sd.max_freq_khz,
           (int)config->assets_sd.autoformat);
    printf("state_fs:    %s\n", fos_state_fs_name());
    if (fos_assets_flash_active()) {
        printf("assets_flash: on the state partition, %lld KB free for assets\n",
               (long long)(fos_assets_flash_free_bytes() / 1024));
    }
    if (fos_assets_internal_active()) {
        printf("internal:    %s, on the state partition, %lld KB free\n", FOS_ASSETS_INTERNAL_PATH,
               (long long)(fos_assets_flash_free_bytes() / 1024));
    }
    if (fos_assets_sd_last_error()[0]) {
        printf("sd_error:    %s\n", fos_assets_sd_last_error());
    }
    printf("sleep:       deep_sleep=%d, deep_sleep_on_battery=%d, wake_check=%lu s, wake_schedule=%d, sleep_mark=%d\n",
           (int)config->deep_sleep,
           (int)config->deep_sleep_on_battery, (unsigned long)config->wake_check_sec,
           (int)config->wake_schedule, (int)config->sleep_mark);
    if (config->gpio_button_count > 0) {
        printf("wake_on_button:");
        int listed = 0;
        for (size_t i = 0; i < config->gpio_button_count; i++) {
            if (!fos_buttons_pin_can_wake(config->gpio_buttons[i].pin)) continue;
            printf("%s GPIO %d (%s)", listed++ ? "," : "", config->gpio_buttons[i].pin,
                   config->gpio_buttons[i].label);
        }
        printf("%s\n", listed ? "" : " none (no button on a wake-capable pad)");
    }
    if (fos_battery_present()) {
        int battery_mv = 0, battery_pct = -1;
        fos_battery_read(&battery_mv, &battery_pct);
        printf("battery:     %d mV (%d%%) on GPIO %d, divider %.2f, enable GPIO %d\n",
               battery_mv, battery_pct,
               (int)config->battery_pin, config->battery_divider,
               (int)config->battery_enable_pin);
    } else {
        printf("battery:     not configured\n");
    }
    if (config->buzzer_pin >= 0) {
        printf("buzzer:      GPIO %d, %u Hz\n", (int)config->buzzer_pin, (unsigned)config->buzzer_tone_hz);
    }
    else printf("buzzer:      none\n");
    const fos_board_extras_t *extras = fos_board_extras(config->hardware_preset);
    if (extras && extras->motor_pin >= 0) printf("motor:       GPIO %d, with every note\n", (int)extras->motor_pin);
    printf("click_sounds: %s (touch_beep=%d)\n", fos_config_click_sounds_name(config->click_sounds),
           config->touch_beep ? 1 : 0);
    if (fos_client_screen_dark()) {
        printf("brightness:  %u%%, %u%% after %lu s idle (0: never), now off\n", config->brightness,
               config->dim_brightness, (unsigned long)config->dim_after_sec);
    } else {
        printf("brightness:  %u%%, %u%% after %lu s idle (0: never), now %d%%\n", config->brightness,
               config->dim_brightness, (unsigned long)config->dim_after_sec, fos_client_brightness_now());
    }
    if (config->dim_render_sec > 0) {
        printf("dim_render:  dimmed, drawn every %lu s on the clock\n", (unsigned long)config->dim_render_sec);
    }
    if (fos_frontlight_present()) {
        printf("frontlight:  %u%%, warmth %u%%, now driven %u cool, %u warm of %d\n", config->frontlight,
               config->frontlight_warmth, fos_frontlight_driven(0), fos_frontlight_driven(1), FOS_FRONTLIGHT_DUTY_MAX);
    }
    if (config->led_pin >= 0) {
        printf("led:         GPIO %d, %s%s\n", (int)config->led_pin, fos_config_led_type_name(config->led_type),
               fos_led_present() ? "" : " (pin refused, see boot log)");
    }
    else printf("led:         none (set led_pin 6; set led_type gpio_inverted)\n");
    {
        char i2c[128];
        fos_i2c_summary(i2c, sizeof(i2c));
        printf("i2c:         %s\n", i2c);
        if (fos_rtc_present()) {
            printf("rtc:         %s, %s\n", fos_rtc_chip_name(fos_rtc_chip()), fos_rtc_time_loaded() ? "clock set from it at boot" : "not used for the clock this boot");
        }
        fos_charger_status_t charger;
        if (fos_charger_present() && fos_charger_read(&charger) == ESP_OK) {
            printf("charger:     sy6974b, usb_power=%d charging=%d charge_done=%d (vbus_stat %u, chrg_stat %u)\n",
                   (int)charger.usb_power, (int)charger.charging, (int)charger.charge_done,
                   (unsigned)charger.vbus_stat, (unsigned)charger.chrg_stat);
        }
        fos_gauge_status_t gauge;
        if (fos_gauge_present() && fos_gauge_read(&gauge) == ESP_OK) {
            printf("gauge:       %s, %d mV %d%% %d mA%s%s%s\n", fos_gauge_chip_name(), gauge.mv, gauge.pct,
                   gauge.current_ma, gauge.present ? "" : " (no cell)", gauge.discharging ? " discharging" : "",
                   gauge.charging ? " charging" : gauge.full ? " full" : "");
        }
    }
    if (config->mic_pins.clk >= 0 && config->mic_pins.data >= 0) {
        printf("microphone:  PDM clk GPIO %d, data GPIO %d, power GPIO %d; voice chat %s%s\n",
               (int)config->mic_pins.clk, (int)config->mic_pins.data, (int)config->mic_pins.pwr,
               config->voice_chat ? "on" : "off", fos_voice_busy() ? " (session running)" : "");
    }
    else if (fos_codec_has_mic()) {
        printf("microphone:  the codec's (codec_pins); voice chat %s%s\n", config->voice_chat ? "on" : "off",
               fos_voice_busy() ? " (session running)" : "");
    }
    else printf("microphone:  none (set mic_pins clk=42,data=41,pwr=38)\n");
    if (config->codec_pins.bclk >= 0 && config->codec_pins.ws >= 0) {
        char codec[FOS_STR_LEN];
        fos_config_format_codec_pins(&config->codec_pins, codec, sizeof(codec));
        printf("codec:       %s%s%s (%s)\n", fos_codec_has_speaker() ? "speaker" : "",
               fos_codec_has_speaker() && fos_codec_has_mic() ? " + " : "",
               fos_codec_has_mic() ? "microphone" : (fos_codec_has_speaker() ? "" : "no chip answered"), codec);
    }
    fos_touch_print_status();
    printf("cpu:         %lu MHz (cpu_mode %s)\n", (unsigned long)(esp_clk_cpu_freq() / 1000000),
           fos_config_cpu_mode_name(config->cpu_mode));
    printf("nim:         %s\n", frameos_nim_info());
    printf("renders:     %lu (last %lld ms)\n",
           (unsigned long)fos_client_render_count(), fos_client_last_render_ms());
    /* Internal RAM is the scarce one and the largest BLOCK is what decides
     * whether TLS can start, so both are printed, against the floors the
     * cloud link actually enforces (FOS_CLOUD_WS_MIN_INTERNAL_* in
     * fos_cloud.h); below them `cloud_error:` above says so outright. The
     * second line is the same pool as malloc() sees it, without the DMA
     * reserve the first line counts (fos_mem.h). */
    size_t internal_free = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    size_t internal_block =
        heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    bool too_low = internal_free < FOS_CLOUD_WS_MIN_INTERNAL_FREE ||
                   internal_block < FOS_CLOUD_WS_MIN_INTERNAL_BLOCK;
    size_t nvs_used = 0, nvs_free = 0, nvs_total = 0;
    if (fos_config_nvs_stats(&nvs_used, &nvs_free, &nvs_total) == ESP_OK) {
        printf("nvs:         %u/%u entries used, %u free\n",
               (unsigned)nvs_used, (unsigned)nvs_total, (unsigned)nvs_free);
    }
    printf("heap:        internal %u free (%u largest block), psram %u free\n",
           (unsigned)internal_free, (unsigned)internal_block,
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
    if (too_low) {
        printf("             TOO LOW for the cloud link (needs %u free / %u block)\n",
               (unsigned)FOS_CLOUD_WS_MIN_INTERNAL_FREE,
               (unsigned)FOS_CLOUD_WS_MIN_INTERNAL_BLOCK);
    }
    printf("             malloc-able %u free (%u largest block); "
           "stacks: render %u B, cloud %u B lowest-ever free\n",
           (unsigned)fos_mem_internal_malloc_free(),
           (unsigned)fos_mem_internal_malloc_largest(),
           (unsigned)fos_client_task_stack_free(),
           (unsigned)fos_cloud_task_stack_free());
    return 0;
}

/* Block-level heap truth, for when the totals in `status` are not enough.
 *
 * "psram 3856 free" says a frame is out of memory but not what took it, and
 * guessing from totals wastes hours. This prints ESP-IDF's per-region
 * breakdown (largest free block, minimum-ever free, allocation counts) for
 * both pools, which is what distinguishes exhaustion from fragmentation and
 * a leak from a big legitimate buffer. */
static int cmd_heapinfo(int argc, char **argv)
{
    (void)argc; (void)argv;
    printf("--- internal (MALLOC_CAP_INTERNAL)\n");
    printf("free=%u largest=%u min_ever_free=%u\n",
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL));
    printf("--- internal as malloc() sees it (MALLOC_CAP_INTERNAL | MALLOC_CAP_DEFAULT)\n");
    printf("free=%u largest=%u min_ever_free=%u\n",
           (unsigned)fos_mem_internal_malloc_free(),
           (unsigned)fos_mem_internal_malloc_largest(),
           (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DEFAULT));
    printf("--- psram (MALLOC_CAP_SPIRAM)\n");
    printf("total=%u free=%u largest=%u min_ever_free=%u\n",
           (unsigned)heap_caps_get_total_size(MALLOC_CAP_SPIRAM),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
           (unsigned)fos_heap_largest_free_block(MALLOC_CAP_SPIRAM),
           (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM));
    fos_system_heap_info_t sys;
    if (fos_system_heap_info(&sys)) {
        /* The system apps' arena (docs/system-apps.md): its least free, and
         * the most that spilled past it, are what size FOS_SYSTEM_HEAP_BYTES. */
        printf("--- system apps (fos_system_heap)\n");
        printf("total=%u free=%u min_ever_free=%u spilled=%u spilled_peak=%u\n", (unsigned)sys.total,
               (unsigned)sys.free_now, (unsigned)sys.min_ever_free, (unsigned)sys.spilled,
               (unsigned)sys.spilled_peak);
    }
    printf("--- per-region detail\n");
    heap_caps_print_heap_info(MALLOC_CAP_SPIRAM);
    heap_caps_print_heap_info(MALLOC_CAP_INTERNAL);
    return 0;
}

/* Which GPIOs are wired to buttons, what they read right now, and — with
 * `buttons watch` — which pin actually moves when someone presses one.
 *
 * A frame whose buttons "do nothing" gives no clue why: the configured pins
 * are invisible in `status`, and fos_buttons logs its wiring at INFO, which
 * the console's WARN level hides. The usual cause is simply that the board's
 * button is not on the GPIO its hardware preset assumes — boards get
 * relabelled and DIY builds differ — and that is a question only the board
 * can answer.
 *
 * `watch` polls a curated safe list. Pins driving the panel, the SD card, USB
 * and the SPI flash/PSRAM are skipped: reconfiguring those as inputs
 * mid-flight would break the very frame being debugged. */
static bool console_pin_in_use(const fos_config_t *config, int pin)
{
    const int used[] = {
        config->pins.rst, config->pins.dc, config->pins.cs, config->pins.cs2,
        config->pins.busy, config->pins.sck, config->pins.mosi, config->pins.pwr,
        config->assets_sd.cs, config->assets_sd.sck,
        config->assets_sd.miso, config->assets_sd.mosi,
        19, 20, /* USB D-/D+ (the USB-Serial/JTAG console) */
#if FOS_CONSOLE_HAS_UART
        U0TXD_GPIO_NUM, U0RXD_GPIO_NUM, /* UART0 console (a board's USB-UART bridge) */
#endif
        /* 26-32 SPI flash, 33-37 octal PSRAM. On an S3 module with octal
         * PSRAM (CONFIG_SPIRAM_MODE_OCT) 33-37 carry the memory bus, and
         * reconfiguring them as inputs takes the running system's RAM away
         * mid-instruction: the first attempt at this scan reset the board
         * with TG1WDT_SYS_RST. Both ranges are excluded unconditionally —
         * quad-PSRAM parts simply lose a few candidate pins, which is a
         * cheap price for a diagnostic that cannot crash the frame it is
         * diagnosing. */
        26, 27, 28, 29, 30, 31, 32,
        33, 34, 35, 36, 37
    };
    for (size_t i = 0; i < sizeof(used) / sizeof(used[0]); i++) {
        if (used[i] == pin) return true;
    }
    return false;
}

static int cmd_buttons(int argc, char **argv)
{
    fos_config_t *config = fos_config();
    printf("configured buttons: %u\n", (unsigned)config->gpio_button_count);
    for (size_t i = 0; i < config->gpio_button_count; i++) {
        const fos_gpio_button_t *b = &config->gpio_buttons[i];
        printf("  GPIO %-2d %-16s level=%d  wakes from deep sleep: %s\n", b->pin, b->label,
               gpio_get_level(b->pin), fos_buttons_pin_can_wake(b->pin) ? "yes" : "no");
    }
    if (config->gpio_button_count == 0) {
        printf("  (none — set them with: set gpio_buttons \"0:BOOT\\n4:KEY1\")\n");
    }
    const fos_board_extras_t *extras = fos_board_extras(config->hardware_preset);
    if (extras && extras->high_key && extras->high_key_pin >= 0) {
        printf("  GPIO %-2d %-16s level=%d  the board's, high while pressed; wakes nothing\n",
               (int)extras->high_key_pin, extras->high_key, gpio_get_level(extras->high_key_pin));
    }
    if (argc < 2 || strcmp(argv[1], "watch") != 0) {
        printf("press a button and run `buttons watch` to find which GPIO it is\n");
        return 0;
    }

    int seconds = argc > 2 ? atoi(argv[2]) : 10;
    if (seconds < 1) seconds = 1;
    if (seconds > 60) seconds = 60;

    /* Deliberately conservative: no flash/PSRAM pins, no USB, nothing the
     * panel or SD card is using. A button on an excluded pin is reported as
     * "not found" rather than risking the board. */
    static const int candidates[] = {0, 1, 2, 3, 4, 5, 6, 7, 14, 15, 16, 17, 18,
                                     21, 42, 43, 44, 45, 46, 47, 48};
    int levels[sizeof(candidates) / sizeof(candidates[0])];
    size_t count = 0;
    int watched[sizeof(candidates) / sizeof(candidates[0])];
    for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
        int pin = candidates[i];
        if (console_pin_in_use(config, pin)) continue;
        gpio_config_t gpio = {
            .pin_bit_mask = 1ULL << pin,
            .mode = GPIO_MODE_INPUT,
            .pull_up_en = GPIO_PULLUP_ENABLE,
            .pull_down_en = GPIO_PULLDOWN_DISABLE,
            .intr_type = GPIO_INTR_DISABLE,
        };
        if (gpio_config(&gpio) != ESP_OK) continue;
        watched[count] = pin;
        levels[count] = gpio_get_level(pin);
        count++;
    }
    printf("watching %u pins for %d s — press the button now\n", (unsigned)count, seconds);
    int64_t end_us = esp_timer_get_time() + (int64_t)seconds * 1000000;
    int changes = 0;
    while (esp_timer_get_time() < end_us) {
        for (size_t i = 0; i < count; i++) {
            int level = gpio_get_level(watched[i]);
            if (level != levels[i]) {
                printf("  GPIO %-2d %d -> %d\n", watched[i], levels[i], level);
                levels[i] = level;
                changes++;
            }
        }
        vTaskDelay(pdMS_TO_TICKS(10));
    }
    if (changes == 0) {
        printf("no pin changed. The button may be on a skipped pin (panel/SD/USB/flash), "
               "wired to a port expander, or not connected to a GPIO at all.\n");
    } else {
        printf("done — set the pin with: set gpio_buttons \"<pin>:KEY1\"\n");
    }
    return 0;
}

/* The frame's own layout choice, the frame page's Layout (layout_choice.nim,
 * docs/scene-layouts.md "On the frame"): a layout's scene id, `none` for no
 * layout around any scene, `-` for each scene's own. The browser flasher sends
 * the one it picked for a standalone frame, so its home (the scene switcher,
 * which wears the frame's choice alone) and a scene installed on the frame
 * later wear it too. Kept as the runtime keeps it: the state of
 * `frame-layout`, `{"active": ...}`, with the Nim host's format marker
 * (embedded_runtime.nim `SceneStateFormatKey`: a file without it is dropped).
 * The runtime reads it once, at its start: `restart` after it. */
#define LAYOUT_CHOICE_STATE_ID "frame-layout"
#define SCENE_STATE_FORMAT_KEY "__persist"
#define SCENE_STATE_FORMAT 2

static int set_layout_choice(const char *value)
{
    if (strlen(value) >= FOS_USB_API_MAX_SCENE_ID) {
        printf("want a layout's scene id, none, or - for each scene's own\n");
        return 1;
    }
    bool own = value[0] == '\0' || strcmp(value, "-") == 0;
    char *json = NULL;
    if (!own) {
        cJSON *state = cJSON_CreateObject();
        if (state != NULL && cJSON_AddStringToObject(state, "active", value) != NULL &&
            cJSON_AddNumberToObject(state, SCENE_STATE_FORMAT_KEY, SCENE_STATE_FORMAT) != NULL) {
            json = cJSON_PrintUnformatted(state);
        }
        cJSON_Delete(state);
        if (json == NULL) {
            printf("out of memory\n");
            return 1;
        }
    }
    bool kept = fos_scene_state_save(LAYOUT_CHOICE_STATE_ID, own ? "{}" : json);
    cJSON_free(json);
    if (!kept) {
        printf("could not keep the layout choice\n");
        return 1;
    }
    printf("layout: %s, from the next start\n", own ? "each scene's own" : value);
    return 0;
}

static int cmd_set(int argc, char **argv)
{
    if (argc < 3) {
        /* The table's keys, then the ones set by hand below. */
        printf("usage: set <key> <value...>, key one of:");
        for (size_t i = 0; i < k_fos_settings_count; i++) {
            const char *name = fos_setting_name(&k_fos_settings[i], FOS_SN_CONSOLE);
            if (name[0]) printf(" %s", name);
        }
        printf(" ap_psk cloud_url cloud_wsurl hostname max_http admin_auth hardware gpio_buttons panel "
               "render_mode interval rotate scaling_mode render_scale time_zone layout assets_path "
               "assets_sd_pins i2c_buses mic_pins touch_pins codec_pins imu_axes usb_folder usb_file "
               "usb_width usb_height bluetooth pins\n");
        return 1;
    }
    fos_config_t *config = fos_config();
    const char *key = argv[1];
    /* join remaining args so values may contain spaces */
    char value[FOS_URL_LEN] = "";
    for (int i = 2; i < argc; i++) {
        if (i > 2) strlcat(value, " ", sizeof(value));
        strlcat(value, argv[i], sizeof(value));
    }

    /* Every setting of the table (settings-store.json): its range or names,
     * a pin's reserved-pad check, then what a change sets going. */
    if (strcmp(key, "max_http") == 0) key = "max_http_response_bytes";
    const fos_setting_t *row = fos_setting_find(FOS_SN_CONSOLE, key);
    if (row) {
        char why[96];
        if (fos_setting_set_text(row, config, value, why, sizeof(why)) != NULL) {
            printf("refusing %s: %s\n", key, why);
            return 1;
        }
        if (row->hook == FOS_SH_USB_DISK) fos_usb_disk_config_changed();
        if (row->hook == FOS_SH_FRONTLIGHT) fos_frontlight_apply();
        if (row->hook == FOS_SH_EMDX) fos_emdx_config_changed();
    }
    else if (strcmp(key, "ap_psk") == 0) {
        size_t len = strlen(value);
        if (len != 0 && (len < 8 || len > 63)) {
            printf("ap_psk must be 8-63 characters (or empty to mint a new one at the next portal start)\n");
            return 1;
        }
        strlcpy(config->ap_psk, value, sizeof(config->ap_psk));
    }
    /* Cloud-frame provisioning (browser flasher / manual): the enrollment
     * task picks these up once Wi-Fi is connected. The claim token is single
     * use and never echoed back — check `status` for the enrollment state. */
    else if (strcmp(key, "cloud_url") == 0) {
        /* Refuse a provider URL the enrollment/WS paths would not use anyway:
         * the claim token, the bearer token and every scene push ride this
         * link, so plain http:// is only accepted for local development hosts
         * (docs/cloud-link.md). Rejecting here means the mistake surfaces at
         * provisioning time instead of as a silent non-enrolling frame. */
        const char *why = NULL;
        if (value[0] && !fos_cloud_url_transport_ok(value, &why)) {
            printf("refusing cloud_url: %s\n", why ? why : "invalid URL");
            return 1;
        }
        strlcpy(config->cloud_url, value, sizeof(config->cloud_url));
    }
    else if (strcmp(key, "cloud_wsurl") == 0) {
        /* Only ever cleared from here. The value itself is set by enrollment
         * (dev providers whose hub is a separate port); typing one in by hand
         * is how a frame ends up dialing somewhere the provider never named.
         * `set cloud_wsurl ""` is the escape hatch for a stale one. */
        if (value[0]) {
            printf("cloud_wsurl is set by enrollment; only clearing is supported "
                   "(set cloud_wsurl \"\")\n");
            return 1;
        }
        fos_cloud_clear_ws_url();
        printf("cloud_wsurl cleared; dialing cloud_url + ws_path from now on\n");
        return 0;
    }
    /* DHCP hostname and the frame's display name; applied to the station
     * netif at the next Wi-Fi (re)connect. */
    else if (strcmp(key, "hostname") == 0) {
        if (!value[0] || strchr(value, ' ') != NULL || strlen(value) >= sizeof(config->hostname)) {
            printf("want a hostname without spaces, e.g. kitchen-frame\n");
            return 1;
        }
        strlcpy(config->hostname, value, sizeof(config->hostname));
    }
    /* Local admin auth for the frame's own HTTP API (setup/control routes
     * outside hotspot mode). Enabling needs a user and password; the
     * password is never echoed back (`status` prints the user only). */
    else if (strcmp(key, "admin_auth") == 0) {
        bool enable = atoi(value) != 0;
        if (enable && (!config->admin_user[0] || !config->admin_pass[0])) {
            printf("set admin_user and admin_pass before enabling admin_auth\n");
            return 1;
        }
        config->admin_auth_enabled = enable;
    }
    else if (strcmp(key, "hardware") == 0 || strcmp(key, "hardware_preset") == 0) {
        /* Integrated boards are bundles, not just labels: the preset implies
         * the panel, the EPD wiring, the buttons and the TF socket. Apply the
         * known ones here so one `set hardware` provisions the whole board —
         * keep the table in sync with EMBEDDED_HARDWARE_PRESETS in
         * backend/app/tasks/embedded_firmware.py. Unknown names are stored
         * as-is (labels from newer backends must not brick provisioning). */
        static const struct {
            const char *name;
            const char *panel;
            const char *pins;
            const char *gpio_buttons;
            int8_t battery_pin;         /* ADC1 GPIO for battery sensing, -1 = none */
            float battery_divider;
            int8_t battery_enable_pin;  /* GPIO held high to switch the divider on, -1 = none */
            /* Power policy for battery boards: deep sleep while on battery,
             * waking every wake_check_sec to check the control plane. 0 = the
             * preset leaves the power settings alone. */
            uint8_t deep_sleep_on_battery;
            uint32_t wake_check_sec;
        } presets[] = {
            /* TF sockets come from fos_board_sd_pins (one table with the
             * stored-config default). */
            { "waveshare_esp32_s3_photopainter", "EPD_7in3e",
              "rst=12,dc=8,cs=9,cs2=-1,busy=13,sck=10,mosi=11,pwr=-1",
              "0:BOOT\n4:KEY1",
              -1, 2.0f, -1, 0, 0 },
            /* The 13.3E6 has BOOT and Reset only; BOOT is a GPIO0 key once
             * booted, and held it talks (fos_board_event_map, fos_codec.c). */
            { "waveshare_esp32_s3_epaper_13_3e6", "EPD_13in3e",
              "rst=2,dc=11,cs=10,cs2=3,busy=12,sck=9,mosi=46,pwr=1",
              "0:BOOT",
              8, 3.0f, -1, 0, 0 },
            /* Good Display ESP32-133C02 (ESP32-S3-WROOM-1-N16R8) with its
             * GDEP133C02: the two chip selects IO18 / IO17, the panel's load
             * switch IO45, D/C wired to IO2 and never used. The Ref2's three
             * keys read high while pressed (fos_board's keys_high); no
             * battery sense. The panel's refresh is chosen by this name in
             * the display component. */
            { "gooddisplay_esp32_133c02", "EPD_13in3e",
              "rst=6,dc=2,cs=18,cs2=17,busy=7,sck=9,mosi=41,pwr=45",
              "12:SW2\n13:SW3\n14:SW4",
              -1, 2.0f, -1, 0, 0 },
            /* TRMNL OG / BWRY (ESP32-C3 firmware). Battery: VBAT through a
             * 2:1 divider on GPIO3 (ADC1_CH3) — usetrmnl/trmnl-firmware
             * PIN_BATTERY 3, adc_battery.cpp multiplies the pin reading by 2. */
            { "trmnl_og", "EPD_7in5_V2",
              "rst=10,dc=5,cs=6,cs2=-1,busy=4,sck=7,mosi=8,pwr=-1",
              "2:BUTTON",
              3, 2.0f, -1, 0, 0 },
            { "trmnl_bwry", "EPD_7in5yr",
              "rst=10,dc=5,cs=6,cs2=-1,busy=4,sck=7,mosi=8,pwr=-1",
              "2:BUTTON",
              3, 2.0f, -1, 0, 0 },
            /* Seeed XIAO ePaper Driver Board (TRMNL DIY kits, XIAO ESP32-S3).
             * Battery: 2:1 divider on GPIO1 (ADC1_CH0) behind a load switch
             * on GPIO6, active high (trmnl-firmware PIN_BATTERY 1 /
             * PIN_VBAT_SWITCH 6 for BOARD_XIAO_EPAPER_DISPLAY). */
            { "trmnl_og_diy_kit", "EPD_7in5_V2_gray",
              "rst=38,dc=10,cs=44,cs2=-1,busy=4,sck=7,mosi=9,pwr=-1",
              "0:BOOT\n5:KEY3",
              1, 2.0f, 6, 0, 0 },
            { "trmnl_4in26_diy_kit", "EPD_4in26",
              "rst=38,dc=10,cs=44,cs2=-1,busy=4,sck=7,mosi=9,pwr=-1",
              "0:BOOT\n2:KEY1",
              1, 2.0f, 6, 0, 0 },
            /* XTEINK X4 (ESP32-C3 firmware). TF socket shares the EPD SPI bus,
             * so SD assets stay off. Battery: 2:1 divider on GPIO0 (ADC1_CH0),
             * trmnl-firmware PIN_BATTERY 0 for BOARD_XTEINK_X4. */
            { "xteink_x4", "EPD_4in26",
              "rst=5,dc=4,cs=21,cs2=-1,busy=6,sck=8,mosi=10,pwr=-1",
              "3:POWER",
              0, 2.0f, -1, 0, 0 },
            /* PicPak (ESP32-C3 firmware, the 16 MB layout of its 32 MB
             * flash): the 4.2" BWRY glass on open-picpak's pin map. Its one
             * key, GPIO2, is also the battery's ADC1_CH2 through a divider
             * the stock firmware multiplies by 1.45 (fos_battery.c lends the
             * key's pin for each read). The LED is fos_board.c's. A 550 mAh
             * cell: deep sleep, waking every 15 min for commands. */
            { "picpak", "EPD_4in2yr",
              "rst=10,dc=8,cs=9,cs2=-1,busy=20,sck=6,mosi=3,pwr=-1",
              "2:BUTTON",
              2, 1.45f, -1, 1, 900 },
            /* XTEINK X4 Pro (ESP32-S3, 16 MB flash, 8 MB PSRAM): the X4's
             * glass on other pins (FreeInk's bring-up), its controller asked
             * at boot (SSD1677, UC8179 or UC8279 by batch: xteink_x4pro.h).
             * Touch, the Home pad, the TF slot, the CW2017 gauge and the
             * frontlight are the board's (fos_board.c). */
            { "xteink_x4_pro", "EPD_4in26_X4PRO",
              "rst=14,dc=18,cs=13,cs2=-1,busy=6,sck=12,mosi=11,pwr=-1",
              "3:POWER\n0:LEFT\n7:RIGHT",
              -1, 2.0f, -1, 0, 0 },
            /* ESP32-C3 dev board with the 0.42" SSD1306 OLED (HW-675 / 01Space):
             * I2C on SDA GPIO5 / SCL GPIO6 carried as mosi/sck, BOOT on GPIO9,
             * 4 MB flash, no PSRAM, no battery. */
            { "esp32_c3_042_oled", "OLED_SSD1306_72x40",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=6,mosi=5,pwr=-1",
              "9:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Seeed SenseCAP Indicator D1/D1S/D1L/D1Pro (ESP32-S3, 8 MB flash,
             * 8 MB PSRAM): the 4" 480x480 ST7701S IPS glass on the chip's RGB
             * interface, its wiring the LCD driver's own board table
             * (lcd_st7701s_rgb.c), so no EPD pins; the top button on GPIO38;
             * the FT6336U touch controller on the LCD's I2C bus
             * (fos_board_touch_pins). The TF socket, the buzzer and the
             * sensors hang off the RP2040 co-processor, out of reach. */
            { "seeed_sensecap_indicator_d1", "LCD_ST7701S_480x480",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "38:BUTTON",
              -1, 2.0f, -1, 0, 0 },
            /* Sunton (GUITION) ESP32-8048S070 (ESP32-S3-WROOM-1, 16 MB flash,
             * 8 MB PSRAM): the 7" 800x480 EK9716 IPS glass on the chip's RGB
             * interface, its wiring the LCD driver's own board table
             * (lcd_st7701s_rgb.c), so no EPD pins; the BOOT key on GPIO0;
             * the GT911 touch controller on the chip's I2C pins
             * (fos_board_touch_pins); the microSD slot on its own SPI bus
             * (fos_board_sd_pins). USB is a CH340 on UART0. */
            { "sunton_esp32_8048s070", "LCD_EK9716_800x480",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "0:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Elecrow CrowPanel Advance 7.0" (ESP32-S3-WROOM-1-N16R8, V1.2):
             * the 800x480 RGB glass's wiring is lcd_st7701s_rgb.c's board
             * table, so no EPD pins; the BOOT key on GPIO0. The bus, the
             * GT911 and the coprocessor's commands come from fos_board.c. */
            { "elecrow_crowpanel_advance_7", "LCD_SC7277_800x480",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "0:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Elecrow CrowPanel Advance 2.8" (ESP32-S3-WROOM-1-N16R8, V1.2):
             * the 320x240 ST7789 on one SPI lane, its wiring the driver's own
             * board table (lcd_qspi_amoled.c), so no EPD pins; the BOOT key
             * on GPIO0. The cell has no divider to an ADC. The bus, touch,
             * microphone, buzzer and TF slot come from fos_board.c. */
            { "elecrow_crowpanel_advance_2in8", "LCD_ST7789_320x240",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "0:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Guition ESP32-4848S040: the LCD's wiring is lcd_st7701s_rgb.c's
             * board table, so no EPD pins. */
            { "guition_esp32_4848s040", "LCD_ST7701S_480x480",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "",
              -1, 2.0f, -1, 0, 0 },
            /* Waveshare ESP32-S3-Touch-AMOLED-1.75 (and its -B, the same
             * board in a case; ESP32-S3R8, 16 MB flash): the round 466x466
             * CO5300 AMOLED on QSPI, its wiring the driver's own board
             * table (lcd_qspi_amoled.c), so no EPD pins; BOOT on GPIO0 and
             * the PWR key on the IO expander's P4 (fos_board_expander_keys).
             * Touch, the codec, the clock, the SD slot and the bus come
             * from fos_board.c; the battery is the AXP2101's gauge. */
            { "waveshare_esp32_s3_touch_amoled_1_75", "AMOLED_CO5300_466x466",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "0:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Waveshare ESP32-S3-Touch-AMOLED-2.06 (ESP32-S3R8, 32 MB
             * flash): the 410x502 CO5300 AMOLED watch glass on QSPI, its
             * wiring the driver's own board table (lcd_qspi_amoled.c), so
             * no EPD pins; BOOT on GPIO0 and PWR on GPIO10, which reads high
             * (fos_board_extras, with the vibration motor). Touch, the
             * codec, the clock, the SD slot and the bus come from
             * fos_board.c; the battery is the AXP2101's gauge. */
            { "waveshare_esp32_s3_touch_amoled_2_06", "AMOLED_CO5300_410x502",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "0:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Waveshare ESP32-S3-RLCD-4.2 (ESP32-S3-WROOM-1-N16R8, 16 MB
             * flash, 8 MB PSRAM): the 4.2" 400x300 ST7305 reflective LCD on
             * SCK11/MOSI12, CS40, D/C5, reset 41, its TE line GPIO6 in the
             * busy slot (rlcd_st7305.c); BOOT on GPIO0 and KEY on GPIO18.
             * The 18650 through a 1/3 divider on GPIO4 (ADC1_CH3). The codec,
             * the clock, the bus and the TF slot come from fos_board.c. */
            { "waveshare_esp32_s3_rlcd_4_2", "RLCD_ST7305_400x300",
              "rst=41,dc=5,cs=40,cs2=-1,busy=6,sck=11,mosi=12,pwr=-1",
              "0:BOOT\n18:KEY",
              4, 3.0f, -1, 0, 0 },
            /* Espressif ESP-Mosaico V1.2 (ESP32-S31, 16 MB flash, 32 MB
             * PSRAM): the square 2.16" 480x480 CO5300 AMOLED on QSPI, its
             * wiring the driver's own board table (lcd_qspi_amoled.c), so no
             * EPD pins; the AI key on GPIO7 and BOOT on GPIO61 (its POWER
             * key is its power chip's). The 3.3 V switch, the touch panel
             * and the bus come from fos_board.c; the battery is the BQ27220
             * gauge's. The S31 image starts as this board (fos_defaults.h). */
            { "espressif_esp_mosaico", "AMOLED_CO5300_480x480",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "7:AI\n61:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Elecrow CrowPanel 2.01" watch (ESP32-S3R8, 16 MB flash): the
             * 240x296 GC9309 IPS on one SPI lane, its wiring the driver's
             * own board table (lcd_qspi_amoled.c), so no EPD pins; BOOT on
             * GPIO0 and the crown's press on GPIO18 (its turns are
             * fos_board_encoder_pins). The battery on GPIO1 behind
             * 100k / 137k. Rails, touch, microphone, LED, the vibration
             * motor and the bus come from fos_board.c. */
            { "elecrow_crowpanel_watch_2in01", "LCD_GC9309_240x296",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "0:BOOT\n18:OK",
              1, 1.73f, -1, 0, 0 },
            /* Elecrow CrowPanel 1.46" rotary (ESP32-S3R8, 16 MB flash): the
             * round 360x360 ST77961 on one SPI lane, its wiring the driver's
             * own board table (lcd_qspi_amoled.c), so no EPD pins; BOOT on
             * GPIO0 and the knob's press on GPIO41 (its turns are
             * fos_board_encoder_pins). The battery divider is on GPIO18,
             * ADC2 (Wi-Fi's): not read. Rail, touch and LED from
             * fos_board.c. */
            { "elecrow_crowpanel_rotary_1in46", "LCD_ST77961_360x360",
              "rst=-1,dc=-1,cs=-1,cs2=-1,busy=-1,sck=-1,mosi=-1,pwr=-1",
              "0:BOOT\n41:OK",
              -1, 2.0f, -1, 0, 0 },
            /* Seeed reTerminal Sticky (ESP32-S3R8, 32MB flash): the panel on
             * SCK13/MOSI14 with EP_PWR_EN GPIO47, the AI/Power key GPIO4 and
             * UP/DOWN GPIO5/6 (Seeed's porting specification). The buzzer
             * (GPIO48, 4 kHz), the PDM microphone (19/20/38), the GT911
             * touch panel, the sensor bus with the BQ27220 fuel gauge and
             * the TF socket on the panel bus all come from fos_board.c. No
             * battery divider: the gauge reads the 750 mAh cell, and the
             * frame deep-sleeps on it, waking every 15 min for commands. */
            { "seeed_reterminal_sticky", "EPD_3in97",
              "rst=17,dc=16,cs=15,cs2=-1,busy=18,sck=13,mosi=14,pwr=47",
              "4:AI\n5:UP\n6:DOWN",
              -1, 2.0f, -1, 1, 900 },
            /* Seeed reTerminal E1001 (7.5" mono) / E1002 (7.3" Spectra 6):
             * same EPD wiring on both. The TF socket shares the panel's bus
             * (fos_board_sd_pins), the green LED is GPIO6 (fos_board_led),
             * the clock, sensor and charger are on I2C (fos_board_i2c_buses).
             * Battery: the E1004's switched 2:1 divider — GPIO1 (ADC1_CH0)
             * enabled by GPIO21 HIGH (trmnl-firmware PIN_BATTERY 1 /
             * PIN_VBAT_SWITCH 21 for both boards). Same heartbeat-LED clash
             * as the E1004: main.c skips the LED when it owns GPIO21. */
            { "seeed_reterminal_e1001", "EPD_7in5_V2_gray",
              "rst=12,dc=11,cs=10,cs2=-1,busy=13,sck=7,mosi=9,pwr=-1",
              "3:REFRESH\n4:LEFT\n5:RIGHT",
              1, 2.0f, 21, 0, 0 },
            { "seeed_reterminal_e1002", "EPD_7in3e",
              "rst=12,dc=11,cs=10,cs2=-1,busy=13,sck=7,mosi=9,pwr=-1",
              "3:REFRESH\n4:LEFT\n5:RIGHT",
              1, 2.0f, 21, 0, 0 },
            /* Seeed reTerminal E1003: 10.3" 1872x1404 sixteen greys, an
             * ED103TC2 behind an IT8951 on the E-series bus — CS10, reset 12,
             * HRDY 13 — answering on MISO GPIO8, which the dc slot carries
             * (the controller has no D/C); panel power GPIO11 (pwr) and the
             * controller's own GPIO21 (cs2), so main.c leaves its heartbeat
             * off. The display component selects the E1003's VCOM, mirror and
             * temperature from this preset name. Keys as the E1001/E1002;
             * battery on GPIO1 ÷2 switched by GPIO40 (Zephyr's board file,
             * Seeed's SenseCraft HMI config). TF socket (power GPIO39), LED
             * (GPIO16), the touch panel and I2C come from fos_board. A
             * 3000 mAh frame: sleeps on battery like the E1004. */
            { "seeed_reterminal_e1003", "EPD_10in3",
              "rst=12,dc=8,cs=10,cs2=21,busy=13,sck=7,mosi=9,pwr=11",
              "3:REFRESH\n4:LEFT\n5:RIGHT",
              1, 2.0f, 40, 1, 900 },
            /* Seeed reTerminal E1004: 13.3" 1200x1600 Spectra 6 (T133A01) on
             * the E-series bus, second CS on GPIO2, reset 38, panel power 12.
             * The display component selects the T133A01 init tuning from this
             * preset name. TF socket, LED (GPIO48) and I2C from fos_board. */
            /* Battery: cell through a 2:1 divider on GPIO1 (ADC1_CH0), switched
             * on by GPIO21 — Seeed's ESPHome cookbook for the E-series. */
            { "seeed_reterminal_e1004", "EPD_13in3e",
              "rst=38,dc=11,cs=10,cs2=2,busy=13,sck=7,mosi=9,pwr=12",
              /* GPIO3 the right arrow, GPIO4 the left arrow, GPIO5 refresh,
               * active low: the E1004 has GPIO3 and GPIO5 the other way
               * round from the E1001/E1002 (Seeed's Arduino cookbook, #527;
               * the 2026-10-12 revert to the E10XX order made a right-arrow
               * press on an E1004 read as REFRESH). */
              "3:RIGHT\n4:LEFT\n5:REFRESH",
              1, 2.0f, 21,
              /* A 5000 mAh frame: sleep between renders while on battery and
               * wake every 15 min for cloud commands (renders still follow the
               * scene's own interval). On USB power it stays connected. */
              1, 900 },
            /* Seeed XIAO ePaper Display Boards (a XIAO ESP32-S3 Plus on the
             * board; Seeed's schematics and Seeed_GFX2): panel power GPIO43,
             * VBAT ÷2 on GPIO1. The EE02 is the E1004's T133A01 and the EE03
             * the E1003's ED103TC2 + IT8951 (answering on MISO GPIO8, the dc
             * slot), with the tuning chosen by these names in the display
             * component; the EE03's SHT40 comes from fos_board. The EE04 and
             * EE05 take many 24-pin panels: a `set panel` after this one
             * picks another. The EE05 differs: KEY3 GPIO8, battery switch
             * GPIO39. */
            { "seeed_xiao_ee02", "EPD_13in3e",
              "rst=38,dc=10,cs=44,cs2=41,busy=4,sck=7,mosi=9,pwr=43",
              "2:KEY1\n3:KEY2\n5:KEY3",
              1, 2.0f, 6, 0, 0 },
            { "seeed_xiao_ee03", "EPD_10in3",
              "rst=38,dc=8,cs=44,cs2=-1,busy=4,sck=7,mosi=9,pwr=43",
              "2:KEY1\n3:KEY2\n5:KEY3",
              1, 2.0f, 6, 0, 0 },
            { "seeed_xiao_ee04", "EPD_7in5_V2",
              "rst=38,dc=10,cs=44,cs2=-1,busy=4,sck=7,mosi=9,pwr=43",
              "2:KEY1\n3:KEY2\n5:KEY3",
              1, 2.0f, 6, 0, 0 },
            { "seeed_xiao_ee05", "EPD_7in5_V2",
              "rst=38,dc=10,cs=44,cs2=-1,busy=4,sck=7,mosi=9,pwr=43",
              "2:KEY1\n3:KEY2\n8:KEY3",
              1, 2.0f, 39, 0, 0 },
            /* Seeed XIAO 7.5" ePaper Panel (a XIAO ESP32-C3: thin client). */
            { "seeed_xiao_epaper_7in5", "EPD_7in5_V2",
              "rst=2,dc=5,cs=3,cs2=-1,busy=4,sck=8,mosi=10,pwr=-1",
              "9:BOOT",
              -1, 2.0f, -1, 0, 0 },
            /* Elecrow CrowPanel 5.79" (ESP32-S3-WROOM-1-N8R8): its glass in
             * black and white with partial updates (EPD_5in79_BW), the
             * panel's supply GPIO7 (high), the TF slot and the LED
             * fos_board.c's. */
            { "elecrow_crowpanel_5in79", "EPD_5in79_BW",
              "rst=47,dc=46,cs=45,cs2=-1,busy=48,sck=12,mosi=11,pwr=7",
              "2:HOME\n1:EXIT\n4:NEXT\n5:OK\n6:PREV",
              -1, 2.0f, -1, 0, 0 },
            /* Elecrow CrowPanel 4.2" e-paper (ESP32-S3-WROOM-1-N8R8): its
             * glass (the Waveshare 4.2" V1's controller) in black and white
             * with partial updates (EPD_4in2_BW), wired as the 5.79". */
            { "elecrow_crowpanel_epd_4in2", "EPD_4in2_BW",
              "rst=47,dc=46,cs=45,cs2=-1,busy=48,sck=12,mosi=11,pwr=7",
              "2:HOME\n1:EXIT\n4:NEXT\n5:OK\n6:PREV",
              -1, 2.0f, -1, 0, 0 },
        };
        strlcpy(config->hardware_preset, value, sizeof(config->hardware_preset));
        for (size_t i = 0; i < sizeof(presets) / sizeof(presets[0]); i++) {
            if (strcmp(value, presets[i].name) != 0) continue;
            strlcpy(config->panel, presets[i].panel, sizeof(config->panel));
            const char *sd_pins = fos_board_sd_pins(presets[i].name);
            /* The board's socket, or none: a preset switch must not leave
             * the old board's SD pins on a board without a slot. */
            config->assets_sd.cs = config->assets_sd.sck = config->assets_sd.miso = -1;
            config->assets_sd.mosi = config->assets_sd.pwr = config->assets_sd.det = -1;
            if (fos_config_parse_pins(presets[i].pins, &config->pins) != ESP_OK ||
                fos_config_parse_gpio_buttons(presets[i].gpio_buttons, config) != ESP_OK ||
                fos_config_parse_assets_sd_pins(sd_pins, &config->assets_sd) != ESP_OK ||
                fos_config_parse_i2c_buses(fos_board_i2c_buses(presets[i].name), config->i2c_buses,
                                           &config->i2c_bus_count) != ESP_OK) {
                printf("internal error applying preset %s\n", presets[i].name);
                return 1;
            }
            config->assets_sd.enabled = sd_pins[0] != '\0';
            int led_pin, led_type;
            fos_board_led(presets[i].name, &led_pin, &led_type);
            config->led_pin = (int8_t)led_pin;
            config->led_type = (uint8_t)led_type;
            config->battery_pin = presets[i].battery_pin;
            config->battery_divider = presets[i].battery_divider;
            config->battery_enable_pin = presets[i].battery_enable_pin;
            config->buzzer_pin = (int8_t)fos_board_buzzer_pin(presets[i].name);
            if (fos_board_buzzer_tone_hz(presets[i].name) > 0) {
                config->buzzer_tone_hz = (uint16_t)fos_board_buzzer_tone_hz(presets[i].name);
            }
            /* What the board's buttons do whatever scene shows (a reTerminal's
             * arrows held walk the scenes); a control plane's push replaces it. */
            fos_board_event_map(presets[i].name, config->event_map, sizeof(config->event_map));

            /* The board's microphone, or none: a preset switch from an E1002
             * to an E1004 must not leave a PDM clock on the E1004's panel
             * reset (docs/voice-chat.md). */
            int mic_clk, mic_data, mic_pwr;
            fos_board_mic_pins(presets[i].name, &mic_clk, &mic_data, &mic_pwr);
            config->mic_pins.clk = (int8_t)mic_clk;
            config->mic_pins.data = (int8_t)mic_data;
            config->mic_pins.pwr = (int8_t)mic_pwr;
            /* The touch panel and the audio codec the same way: the board's
             * or none (fos_touch.c, fos_codec.c). */
            memset(&config->touch_pins, -1, sizeof(config->touch_pins));
            fos_config_parse_touch_pins(fos_board_touch_pins(presets[i].name), &config->touch_pins);
            memset(&config->codec_pins, -1, sizeof(config->codec_pins));
            fos_config_parse_codec_pins(fos_board_codec_pins(presets[i].name), &config->codec_pins);
            if (presets[i].deep_sleep_on_battery) {
                config->deep_sleep_on_battery = true;
                config->wake_check_sec = presets[i].wake_check_sec;
            }
            printf("applied %s: panel=%s pins=%s buttons=%u sd_pins=%s battery_pin=%d led=%d i2c=%s\n",
                   presets[i].name, presets[i].panel, presets[i].pins,
                   (unsigned)config->gpio_button_count,
                   sd_pins[0] ? sd_pins : "(none)",
                   (int)presets[i].battery_pin, (int)config->led_pin,
                   fos_board_i2c_buses(presets[i].name)[0] ? fos_board_i2c_buses(presets[i].name) : "(none)");
            break;
        }
    }
    else if (strcmp(key, "gpio_buttons") == 0) {
        /* The stored spec is newline-separated pin:LABEL lines; commas make
         * it typeable on one console line (`set gpio_buttons 0:BOOT,4:KEY1`;
         * an empty value clears the buttons). */
        for (char *c = value; *c; c++) {
            if (*c == ',') *c = '\n';
        }
        if (fos_config_parse_gpio_buttons(value, config) != ESP_OK) {
            printf("bad button spec, want e.g. 0:BOOT,4:KEY1\n");
            return 1;
        }
    }
    else if (strcmp(key, "panel") == 0) {
        /* Every supported panel is compiled in, so an unknown key can only be
         * a typo — and it would surface as a frame that renders to nothing
         * after the next restart. Refuse it now, while someone is looking. */
        if (!fos_display_panel_known(value)) {
            printf("unknown panel \"%s\" — this firmware compiles in %u panels; "
                   "see the setup portal's list or `set panel none`\n",
                   value, (unsigned)fos_display_panel_count());
            return 1;
        }
        strlcpy(config->panel, value, sizeof(config->panel));
    }
    else if (strcmp(key, "render_mode") == 0)
        config->render_mode = (strcmp(value, "remote") == 0 || strcmp(value, "1") == 0)
            ? FOS_RENDER_REMOTE : FOS_RENDER_LOCAL;
    /* A frame has no refresh interval any more (its scenes do), but a
     * control plane from before still provisions `set interval N`: taken and
     * dropped, so that provisioning does not fail on it. */
    else if (strcmp(key, "interval") == 0) {
        printf("ok: interval ignored (a frame renders on its scenes' refresh intervals)\n");
        return 0;
    }
    else if (strcmp(key, "rotate") == 0) {
        uint16_t rot = 0;
        if (!fos_config_normalize_rotate(strtod(value, NULL), &rot)) {
            printf("bad rotate value, want 0, 90, 180 or 270\n");
            return 1;
        }
        config->rotate = rot;
    }
    else if (strcmp(key, "scaling_mode") == 0) {
        char mode[16];
        if (!fos_config_normalize_scaling_mode(value, mode, sizeof(mode))) {
            printf("bad scaling_mode value, want contain, cover, stretch or center\n");
            return 1;
        }
        strlcpy(config->scaling_mode, mode, sizeof(config->scaling_mode));
    }
    else if (strcmp(key, "render_scale") == 0) {
        /* Live like scaling_mode: fos_client pushes it on the next pass. */
        uint16_t milli = 0;
        if (!fos_config_parse_render_scale(value, &milli)) {
            printf("render_scale: 0 (automatic) to 4\n");
            return 1;
        }
        config->render_scale_milli = milli;
    }
    else if (strcmp(key, "time_zone") == 0) {
        /* IANA name ("Europe/Brussels"); "" or UTC clears it. The zone's
         * tzdata slice is fetched from tz.frameos.net on the next online
         * render pass (fos_tz.h). Applied live: localtime, QuickJS Date and
         * the schedule follow on the next call. */
        const char *zone = (strcmp(value, "\"\"") == 0 || strcmp(value, "-") == 0) ? "" : value;
        if (strcmp(zone, "UTC") == 0 || strcmp(zone, "Etc/UTC") == 0) zone = "";
        if (zone[0] && (strchr(zone, ' ') != NULL || strlen(zone) >= sizeof(config->time_zone))) {
            printf("want an IANA name such as Europe/Brussels\n");
            return 1;
        }
        if (strcmp(config->time_zone, zone) != 0) {
            strlcpy(config->time_zone, zone, sizeof(config->time_zone));
            fos_tz_clear();
        }
        if (!zone[0]) fos_tz_install(NULL);
        else printf("time zone %s; tz data %s\n", zone,
                    fos_tz_slice_missing() ? "fetched from tz.frameos.net on the next online render" : "installed");
    }
    /* Not config: kept beside the scenes, where the frame page keeps it. */
    else if (strcmp(key, "layout") == 0)
        return set_layout_choice(value);
    else if (strcmp(key, "assets_path") == 0) {
        if (!fos_assets_mount_point_valid(value)) {
            printf("bad assets_path, want an absolute mount point of at most %d bytes "
                   "outside /state and /dev, e.g. /srv/assets\n", FOS_ASSETS_MOUNT_POINT_MAX);
            return 1;
        }
        strlcpy(config->assets_path, value, sizeof(config->assets_path));
    }
    else if (strcmp(key, "assets_sd_pins") == 0) {
        if (fos_config_parse_assets_sd_pins(value, &config->assets_sd) != ESP_OK) {
            printf("bad SD pin spec, want e.g. cs=38,sck=39,miso=40,mosi=41\n");
            return 1;
        }
    }
    /* The peripheral I2C buses, probed again at once (fos_i2c.c). */
    else if (strcmp(key, "i2c_buses") == 0) {
        if (fos_config_parse_i2c_buses(value, config->i2c_buses, &config->i2c_bus_count) != ESP_OK) {
            printf("bad i2c spec, want e.g. sda=19,scl=20;sda=39,scl=40 (or \"\" for none)\n");
            return 1;
        }
        fos_i2c_init();
    }
    /* The PDM microphone (docs/voice-chat.md): `clk=42,data=41,pwr=38`, or
     * `none`. The reserved-pad check as for a button: a PDM clock on a flash
     * pad is a boot loop. */
    else if (strcmp(key, "mic_pins") == 0) {
        fos_mic_pins_t pins = config->mic_pins;
        if (strcmp(value, "none") == 0 || strcmp(value, "-1") == 0) {
            pins.clk = pins.data = pins.pwr = -1;
        } else if (fos_config_parse_mic_pins(value, &pins) != ESP_OK) {
            printf("usage: set mic_pins clk=<gpio>,data=<gpio>[,pwr=<gpio|-1>] | none\n");
            return 1;
        }
        const int candidates[] = {pins.clk, pins.data, pins.pwr};
        for (size_t i = 0; i < 3; i++) {
            const char *why = candidates[i] >= 0 ? fos_config_gpio_pin_reserved(candidates[i]) : NULL;
            if (why != NULL) {
                printf("refusing mic GPIO %d: %s\n", candidates[i], why);
                return 1;
            }
        }
        config->mic_pins = pins;
    }
    /* The touch panel's and the codec's pins (fos_touch.c, fos_codec.c),
     * the same shape and the same reserved-pad check; both take effect at
     * the next boot (the controller is reset and probed once). */
    else if (strcmp(key, "touch_pins") == 0 || strcmp(key, "codec_pins") == 0) {
        bool touch = key[0] == 't';
        fos_touch_pins_t touch_pins = config->touch_pins;
        fos_codec_pins_t codec_pins = config->codec_pins;
        if (strcmp(value, "none") == 0 || strcmp(value, "-1") == 0) {
            memset(&touch_pins, -1, sizeof(touch_pins));
            memset(&codec_pins, -1, sizeof(codec_pins));
        } else if ((touch ? fos_config_parse_touch_pins(value, &touch_pins)
                          : fos_config_parse_codec_pins(value, &codec_pins)) != ESP_OK) {
            printf(touch ? "usage: set touch_pins sda=<gpio>,scl=<gpio>,int=<gpio>[,rst=<gpio>][,en=<gpio>] | none\n"
                         : "usage: set codec_pins bclk=<gpio>,ws=<gpio>[,mclk=<gpio>][,din=<gpio>][,dout=<gpio>][,pa=<gpio>] | none\n");
            return 1;
        }
        const int8_t *candidates = touch ? (const int8_t *)&touch_pins : (const int8_t *)&codec_pins;
        size_t count = touch ? sizeof(touch_pins) : sizeof(codec_pins);
        for (size_t i = 0; i < count; i++) {
            const char *why = candidates[i] >= 0 ? fos_config_gpio_pin_reserved(candidates[i]) : NULL;
            if (why != NULL) {
                printf("refusing %s GPIO %d: %s\n", key, candidates[i], why);
                return 1;
            }
        }
        if (touch) config->touch_pins = touch_pins;
        else config->codec_pins = codec_pins;
        printf("%s saved; takes effect at the next boot\n", key);
    }
    else if (strcmp(key, "imu_axes") == 0) {
        /* The accelerometer's axes on the panel (docs/accelerometer.md):
         * live, the next reading uses them; "default" for the board's. */
        fos_motion_axes_t axes;
        if (strcmp(value, "default") == 0) {
            config->imu_axes[0] = '\0';
        } else if (strlen(value) < sizeof(config->imu_axes) && fos_motion_parse_axes(value, &axes)) {
            strlcpy(config->imu_axes, value, sizeof(config->imu_axes));
        } else {
            printf("imu_axes: x=<axis>,y=<axis>,z=<axis>, each [-]x, [-]y or [-]z once (x=-y,y=x,z=z), or default\n");
            return 1;
        }
        fos_imu_axes_changed();
    }
    else if (strcmp(key, "usb_folder") == 0) {
        /* The USB disk's folder (usb_disk_panel.h): "/" is the root. Live:
         * the next picture goes there. */
        const char *folder = strcmp(value, "/") == 0 ? "" : value;
        if (folder[0] && !fos_usb_volume_name_ok(folder)) {
            printf("usb_folder: a folder name a stick can hold (1 to 63 letters, none of \" * / : < > ? \\ |), "
                   "or / for the root\n");
            return 1;
        }
        strlcpy(config->usb_folder, folder, sizeof(config->usb_folder));
        fos_usb_disk_config_changed();
    }
    else if (strcmp(key, "usb_file") == 0) {
        /* The picture's name without its extension, {n} its number. */
        if (strlen(value) >= sizeof(config->usb_file) || !fos_usb_volume_pattern_ok(value)) {
            printf("usb_file: a file name a stick can hold, without its extension; {n} is the picture's number\n");
            return 1;
        }
        strlcpy(config->usb_file, value, sizeof(config->usb_file));
        fos_usb_disk_config_changed();
    }
    else if (strcmp(key, "usb_width") == 0 || strcmp(key, "usb_height") == 0) {
        int px = atoi(value);
        if (px != 0 && (px < 64 || px > 8192)) {
            printf("%s: 64 to 8192 pixels, or 0 for 1920x1080\n", key);
            return 1;
        }
        if (key[4] == 'w') config->usb_width = (uint16_t)px;
        else config->usb_height = (uint16_t)px;
    }
    else if (strcmp(key, "bluetooth") == 0) {
        config->bluetooth = atoi(value) != 0;
        esp_err_t bt_err = fos_bt_set_enabled(config->bluetooth);
        if (bt_err != ESP_OK) printf("bluetooth saved; could not start now (%s): it starts at the next boot\n",
                                     esp_err_to_name(bt_err));
    }
    else if (strcmp(key, "pins") == 0) {
        if (fos_config_parse_pins(value, &config->pins) != ESP_OK) {
            printf("bad pin spec, want e.g. rst=5,dc=4,cs=3,cs2=-1,busy=6,sck=7,mosi=9,pwr=-1\n");
            return 1;
        }
    } else {
        printf("unknown key \"%s\"\n", key);
        return 1;
    }
    /* Said, not assumed: a value that did not reach NVS is gone at the next
     * restart (allow_local_network 0 would come back as it was). */
    esp_err_t err = fos_config_save();
    if (err != ESP_OK) {
        printf("error: %s is set until the next restart but was NOT saved: %s\n", key, esp_err_to_name(err));
        return 1;
    }
    bool live = (row && row->hook != FOS_SH_NONE) || strcmp(key, "imu_axes") == 0 ||
                strcmp(key, "usb_folder") == 0 || strcmp(key, "usb_file") == 0;
    printf(row && (row->flags & FOS_SF_RESTART) ? "ok: %s set (takes effect at the next boot)\n"
           : live                                ? "ok: %s set (live)\n"
                                                 : "ok: %s set (some settings need `restart`)\n",
           key);
    /* A frame that was never on the cloud runs no cloud task: provisioning
     * one (the flasher's `set cloud_url` + `set claim_token`) starts it. */
    if (strcmp(key, "claim_token") == 0 || strcmp(key, "cloud_url") == 0) fos_cloud_start();
    if (strcmp(key, "backend") == 0 && value[0] && fos_cloud_state() == FOS_CLOUD_ENROLLED) {
        print_backend_owns_cloud_frame();
    }
    return 0;
}

static int cmd_wifi(int argc, char **argv)
{
    if (argc < 2) {
        printf("usage: wifi <ssid> [password]\n");
        return 1;
    }
    fos_config_t *config = fos_config();
    strlcpy(config->wifi_ssid, argv[1], sizeof(config->wifi_ssid));
    strlcpy(config->wifi_pass, argc > 2 ? argv[2] : "", sizeof(config->wifi_pass));
    esp_err_t err = fos_config_save();
    if (err != ESP_OK) {
        printf("error: wifi credentials were NOT saved (%s); not restarting\n", esp_err_to_name(err));
        return 1;
    }
    printf("wifi credentials saved, restarting...\n");
    fos_restart_notice("Restarting...");
    esp_restart();
    return 0;
}

static int cmd_wifi_scan(int argc, char **argv)
{
    wifi_mode_t mode = WIFI_MODE_NULL;
    esp_err_t err = esp_wifi_get_mode(&mode);
    if (err != ESP_OK) {
        printf("wifi-scan: get mode failed: %s\n", esp_err_to_name(err));
        return 1;
    }
    /* scan_only suppresses the auto-reconnect for the whole scan window —
     * otherwise a connected STA races the scan ("STA is connecting"). */
    fos_wifi_set_scan_only(true);
    if (mode == WIFI_MODE_AP) {
        err = esp_wifi_set_mode(WIFI_MODE_APSTA);
        if (err != ESP_OK) {
            fos_wifi_set_scan_only(false);
            printf("wifi-scan: switch to APSTA failed: %s\n", esp_err_to_name(err));
            return 1;
        }
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    esp_wifi_disconnect();
    vTaskDelay(pdMS_TO_TICKS(200));

    wifi_scan_config_t scan_config = {
        .show_hidden = true,
    };
    printf("wifi-scan: scanning...\n");
    err = esp_wifi_scan_start(&scan_config, true);
    fos_wifi_set_scan_only(false);
    if (err != ESP_OK) {
        esp_wifi_connect();
        printf("wifi-scan: scan failed: %s\n", esp_err_to_name(err));
        return 1;
    }

    uint16_t total = 0;
    esp_wifi_scan_get_ap_num(&total);
    uint16_t count = total > 20 ? 20 : total;
    wifi_ap_record_t records[20] = {0};
    err = esp_wifi_scan_get_ap_records(&count, records);
    esp_wifi_connect(); /* resume the STA link the scan dropped */
    if (err != ESP_OK) {
        esp_wifi_clear_ap_list();
        printf("wifi-scan: read results failed: %s\n", esp_err_to_name(err));
        return 1;
    }

    printf("wifi-scan: %u APs found", (unsigned)total);
    if (total > count) printf(" (showing strongest %u)", (unsigned)count);
    printf("\n");
    for (uint16_t i = 0; i < count; i++) {
        printf("%2u: ch=%2u rssi=%4d auth=%-9s ssid=\"%s\"\n",
               (unsigned)(i + 1),
               (unsigned)records[i].primary,
               (int)records[i].rssi,
               auth_mode_name(records[i].authmode),
               (char *)records[i].ssid);
    }
    return 0;
}

static int cmd_render(int argc, char **argv)
{
    fos_client_render_fresh();
    printf("render triggered\n");
    return 0;
}

static int cmd_event(int argc, char **argv)
{
    /* Send a scene event by hand. Scene event handlers were previously only
     * reachable by physically pressing a button wired to the right GPIO with
     * the label the scene happens to filter on — three things that all have
     * to line up before anything visibly happens, and nothing tells you which
     * one is wrong when it does not. This exercises the same path the button
     * driver and the HTTP /event/<name> route use. */
    if (argc < 2) {
        printf("usage: event <name> [json payload]\n");
        printf("  e.g. event button {\"label\":\"A\"}   (the label a scene node filters on)\n");
        return 1;
    }
    const char *payload = argc >= 3 ? argv[2] : "{}";
    /* `system`: a person at the serial console is the device's own operator,
     * the origin the contract refuses nothing. Routed like every other producer's
     * (fos_events.c), so `event render`, `event setCurrentScene {...}` and
     * `event reboot` do here what they do over HTTP. */
    switch (fos_events_dispatch(FOS_ORIGIN_SYSTEM, argv[1], payload)) {
        case FOS_EVENT_DONE:
            break;
        case FOS_EVENT_REFUSED:
            printf("event refused: not one the console may send\n");
            return 1;
        default:
            printf("event rejected: %s\n",
                   frameos_nim_available() ? "the scene runtime did not take it (see the log)"
                                           : "no interpreted scene runtime on this build");
            return 1;
    }
    printf("sent %s %s\n", argv[1], payload);
    return 0;
}

static void display_test_set_4bpp(uint8_t *buf, int width, int x, int y, uint8_t color)
{
    size_t row_bytes = ((size_t)width + 1u) / 2u;
    size_t offset = (size_t)y * row_bytes + (size_t)x / 2u;
    if ((x & 1) == 0) {
        buf[offset] = (uint8_t)((buf[offset] & 0x0F) | ((color & 0x0F) << 4));
    } else {
        buf[offset] = (uint8_t)((buf[offset] & 0xF0) | (color & 0x0F));
    }
}

static uint8_t display_test_color_4bpp(const char *name)
{
    if (strcmp(name, "black") == 0) return 0x0;
    if (strcmp(name, "yellow") == 0) return 0x2;
    if (strcmp(name, "red") == 0) return 0x3;
    if (strcmp(name, "blue") == 0) return 0x5;
    if (strcmp(name, "green") == 0) return 0x6;
    return 0x1; /* white */
}

static int cmd_display_test(int argc, char **argv)
{
    const char *mode = argc >= 2 ? argv[1] : "bands";
    int width = fos_display_width();
    int height = fos_display_height();
    fos_pixel_format_t format = fos_display_format();
    size_t len = fos_display_buffer_size();
    if (!fos_display_present() || width <= 0 || height <= 0 || len == 0) {
        printf("display_test: no display configured\n");
        return 1;
    }

    uint8_t *buf = fos_framebuffer_acquire(len);
    if (!buf) {
        printf("display_test: allocation failed (%u bytes)\n", (unsigned)len);
        return 1;
    }

    if (format == FOS_PIXEL_4BPP_SPECTRA6 || format == FOS_PIXEL_4BPP_7COLOR ||
        format == FOS_PIXEL_4BPP_GRAY) {
        memset(buf, 0x11, len);
        if (strcmp(mode, "bands") == 0) {
            static const uint8_t colors[] = {0x0, 0x3, 0x6, 0x5, 0x2, 0x1};
            int color_count = (int)(sizeof(colors) / sizeof(colors[0]));
            for (int y = 0; y < height; y++) {
                for (int x = 0; x < width; x++) {
                    int band = (x * color_count) / width;
                    if (band < 0) band = 0;
                    if (band >= color_count) band = color_count - 1;
                    display_test_set_4bpp(buf, width, x, y, colors[band]);
                }
            }
        } else {
            uint8_t color = display_test_color_4bpp(mode);
            uint8_t packed = (uint8_t)((color << 4) | color);
            memset(buf, packed, len);
        }
    } else if (format == FOS_PIXEL_RGB565) {
        /* Colour bands on an LCD, or one named colour. */
        static const struct { const char *name; uint16_t word; } named[] = {
            {"black", 0x0000}, {"white", 0xFFFF}, {"red", 0xF800}, {"green", 0x07E0},
            {"blue", 0x001F}, {"yellow", 0xFFE0},
        };
        static const uint16_t bands[] = {0x0000, 0xF800, 0x07E0, 0x001F, 0xFFE0, 0xFFFF};
        uint16_t *pixels = (uint16_t *)buf;
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) {
                uint16_t word = 0xFFFF;
                if (strcmp(mode, "bands") == 0) {
                    int band = (x * 6) / width;
                    word = bands[band < 0 ? 0 : band > 5 ? 5 : band];
                } else {
                    for (size_t i = 0; i < sizeof(named) / sizeof(named[0]); i++) {
                        if (strcmp(mode, named[i].name) == 0) word = named[i].word;
                    }
                }
                pixels[(size_t)y * (size_t)width + (size_t)x] = word;
            }
        }
    } else {
        memset(buf, 0x00, len);
    }

    printf("display_test: mode=%s panel=%s %dx%d format=%d bytes=%u\n",
           mode, fos_display_selected_panel(), width, height, (int)format, (unsigned)len);
    esp_err_t err = fos_display_blit(buf, len);
    fos_framebuffer_release(buf);
    fos_client_note_panel_drawn(); /* the next render refreshes over it */
    printf("display_test: %s (%d)\n", err == ESP_OK ? "ESP_OK" : esp_err_to_name(err), (int)err);
    return err == ESP_OK ? 0 : 1;
}

/* Explicit SD-card maintenance. The boot mount only formats a card whose raw
 * sectors prove it empty (an exFAT card full of photos is indistinguishable
 * from a blank one at the FatFs API, so the proof has to come from reading the
 * sectors directly), and never re-probes the socket after boot — so formatting
 * a card the probe refused, and picking up a card inserted while the frame was
 * running, both have to be asked for by hand, here. `format` deliberately
 * overrides the probe: the warning below is the user's informed consent. */
static int cmd_sd(int argc, char **argv)
{
    const char *action = argc >= 2 ? argv[1] : "status";
    esp_err_t err = ESP_OK;
    if (strcmp(action, "remount") == 0) {
        err = fos_assets_sd_remount();
    } else if (strcmp(action, "format") == 0) {
        /* Writes a filesystem only to a card that carries no volume this
         * firmware can mount; a card that mounts is never erased. */
        printf("sd: FORMATTING - this ERASES everything on an unreadable card and is\n"
               "    NOT undoable. It is meant for a blank card. If the card only looks\n"
               "    empty to the frame because it is exFAT, pull it out and copy the\n"
               "    files off on a computer first.\n");
        err = fos_assets_sd_format();
    } else if (strcmp(action, "status") != 0) {
        printf("usage: sd [status|remount|format]\n");
        return 1;
    }
    printf("sd: mounted=%d path=%s capacity=%llu bytes\n",
           (int)fos_assets_sd_mounted(), fos_config()->assets_path,
           (unsigned long long)fos_assets_sd_capacity_bytes());
    if (fos_assets_sd_last_error()[0]) {
        printf("sd_error:    %s\n", fos_assets_sd_last_error());
    }
    return err == ESP_OK ? 0 : 1;
}

static int cmd_ota(int argc, char **argv)
{
    const char *plane = "backend";
    if (argc > 1 && strcmp(argv[1], "downgrade") == 0) {
        /* The one way past the downgrade refusal in fos_ota.c: a person at
         * the console asking for it. Armed for a single manifest fetch. */
        fos_ota_allow_downgrade_once();
        printf("ota: an older release offered by the control plane will be installed this once\n");
    } else if (argc > 1) {
        printf("usage: ota [downgrade]\n");
        return 1;
    }
    esp_err_t err = fos_ota_request(&plane);
    /* CONFIG_ESP_ERR_TO_NAME_LOOKUP is off (flash budget), so every code —
     * ESP_OK included — would print as "UNKNOWN ERROR" here. */
    if (err == ESP_OK) {
        printf("ota: check requested (%s)\n", plane);
    } else {
        printf("ota: request failed 0x%x (%s)\n", (unsigned)err, plane);
    }
    return err == ESP_OK ? 0 : 1;
}

static int cmd_scenes(int argc, char **argv)
{
    printf("scenes: %d loaded, etag %s\n", fos_scenes_loaded(),
           fos_scenes_etag()[0] ? fos_scenes_etag() : "none");
    printf("%s\n", frameos_nim_scene_info_json());
    fos_scenes_request_sync();
    fos_client_render_now();
    printf("sync requested; the render task pulls from the backend next pass\n");
    return 0;
}

static int cmd_scene_state(int argc, char **argv)
{
    printf("%s\n", frameos_nim_scene_state_json());
    return 0;
}

static int cmd_scene(int argc, char **argv)
{
    if (argc < 2) {
        printf("usage: scene <scene-id>\n");
        printf("%s\n", frameos_nim_scene_info_json());
        return 1;
    }
    esp_err_t err = fos_scenes_select(argv[1]);
    if (err != ESP_OK) {
        printf("scene select failed: %s\n", esp_err_to_name(err));
        return 1;
    }
    fos_client_render_now();
    printf("scene queued: %s\n", argv[1]);
    return 0;
}

static void usb_api_ok(const char *name)
{
    printf("%s %s\n", USB_API_OK, name);
    fflush(stdout);
}

static void usb_api_error(const char *name, esp_err_t err, const char *message)
{
    printf("%s %s %s %s\n", USB_API_ERROR, name, esp_err_to_name(err), message ? message : "");
    fflush(stdout);
}

static void usb_api_ready(const char *name)
{
    /* A command sent "...\r\n" ran at the CR (fos_console_line.h), and its LF
     * is still on the wire: read as the payload's first byte, it pushed the
     * payload's last byte out of the read. An upload lost its closing `}`
     * that way and was stored as it came (2026-11-08). Drained here, before
     * READY, so it cannot be payload: the host sends none before READY. */
    s_payload_first = -1;
    if (s_line_cr) {
        s_line_cr = false;
        uint8_t ch;
        if (console_channel_read(s_active_channel, &ch, 1, pdMS_TO_TICKS(5)) == 1 && ch != '\n') {
            s_payload_first = ch; /* a host that did not wait: its first byte */
        }
    }
    printf("%s %s\n", USB_API_READY, name);
    fflush(stdout);
}

/* The bit rate the active channel actually carries: the UART's configured
 * baud, or USB full speed for the Serial/JTAG port (12 Mbit/s nominal; the
 * console path sees far less, so it is treated as 921600 — still a small
 * fraction of the floor for any payload the caps allow). */
static uint32_t console_channel_bits_per_second(fos_console_channel_t channel)
{
    switch (channel) {
#if FOS_CONSOLE_HAS_UART
    case FOS_CONSOLE_CHANNEL_UART:
        return (uint32_t)CONFIG_ESP_CONSOLE_UART_BAUDRATE;
#endif
#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
    case FOS_CONSOLE_CHANNEL_USB_SERIAL_JTAG:
        return 921600;
#endif
#if FOS_CONSOLE_HAS_USB_CDC
    /* USB high speed, but stdout is also the UART's: its 115200 baud paces
     * every reply, as on the S3's USB-Serial/JTAG. */
    case FOS_CONSOLE_CHANNEL_USB_CDC:
        return 921600;
#endif
    default:
        return 115200;
    }
}

/* How long a payload of `len` bytes may take on the active channel: a 30 s
 * floor plus twice the wire time (fos_upload_limits.h), so the 32 MB
 * layout's 4 MB scene cap fits at 115200 baud where a fixed 180 s did not. */
static TickType_t usb_api_payload_timeout_ticks(size_t len)
{
    return pdMS_TO_TICKS(fos_upload_payload_timeout_ms(len, console_channel_bits_per_second(s_active_channel)));
}

static bool usb_api_read_exact_locked(uint8_t *buf, size_t len, TickType_t timeout_ticks, size_t *bytes_read)
{
    size_t off = 0;
    TickType_t start = xTaskGetTickCount();
    if (bytes_read) *bytes_read = 0;
    if (s_payload_first >= 0 && len > 0) {
        buf[off++] = (uint8_t)s_payload_first;
        if (bytes_read) *bytes_read = off;
    }
    s_payload_first = -1;
    while (off < len) {
        /* The payload follows the command on the same channel. */
        size_t remaining = len - off;
        uint32_t chunk = remaining > FOS_USB_API_PAYLOAD_READ_CHUNK
                             ? FOS_USB_API_PAYLOAD_READ_CHUNK
                             : (uint32_t)remaining;
        int count = console_channel_read(s_active_channel, buf + off, chunk, pdMS_TO_TICKS(20));
        if (count > 0) {
            off += (size_t)count;
            if (bytes_read) *bytes_read = off;
            taskYIELD();
            continue;
        }
        if ((xTaskGetTickCount() - start) >= timeout_ticks) {
            return false;
        }
        /* At least one full tick: pdMS_TO_TICKS(1) is 0 ticks at 100Hz. */
        vTaskDelay(pdMS_TO_TICKS(10));
    }
    return true;
}

/* Reads `len` payload bytes with the console task raised above the render
 * task for the duration (see FOS_CONSOLE_PAYLOAD_PRIORITY). The timeout is
 * sized from `len` and the channel's bit rate. */
static bool usb_api_read_exact(uint8_t *buf, size_t len, size_t *bytes_read)
{
    UBaseType_t idle_priority = uxTaskPriorityGet(NULL);
    vTaskPrioritySet(NULL, FOS_CONSOLE_PAYLOAD_PRIORITY);
    bool ok = usb_api_read_exact_locked(buf, len, usb_api_payload_timeout_ticks(len), bytes_read);
    vTaskPrioritySet(NULL, idle_priority);
    return ok;
}

/* A `scenes-deflated set` past what is held in memory, inflated as the
 * scene store reads it (fos_scenes_set_streamed): the deflated body is held,
 * a third of the JSON, and the rest goes through tinfl's 32 KB window. Held
 * whole first because the console has no flow control: at 115200 baud a
 * slot file made while the bytes come (a second on a 24 MB /state) would
 * overrun the UART's buffer. */
typedef struct {
    tinfl_decompressor inflater;
    const uint8_t *in;
    size_t in_left;
    size_t at;       /* where tinfl writes next in `window` */
    size_t out_at;   /* inflated bytes not handed over yet: from here, */
    size_t out_left; /* this many */
    size_t stored;   /* inflated bytes the store has taken */
    tinfl_status status;
    uint8_t window[TINFL_LZ_DICT_SIZE];
} usb_inflate_t;

static int usb_inflate_read(void *ctx, char *buf, int len)
{
    usb_inflate_t *z = ctx;
    while (z->out_left == 0) {
        if (z->status == TINFL_STATUS_DONE) return 0;
        /* All of the input is there: wanting more is a stream cut short. */
        if (z->status < 0 || z->status == TINFL_STATUS_NEEDS_MORE_INPUT) return -1;
        /* A line a window: storing a set takes as long as sending it did, and
         * the page at the other end draws its bar from this. */
        printf("%s scenes-deflated %u\n", USB_API_PROGRESS, (unsigned)z->stored);
        size_t in_size = z->in_left, out_size = TINFL_LZ_DICT_SIZE - z->at;
        z->status = tinfl_decompress(&z->inflater, z->in, &in_size, z->window, z->window + z->at, &out_size,
                                     TINFL_FLAG_PARSE_ZLIB_HEADER);
        z->in += in_size;
        z->in_left -= in_size;
        z->out_at = z->at;
        z->out_left = out_size;
        z->stored += out_size;
        z->at = (z->at + out_size) & (TINFL_LZ_DICT_SIZE - 1);
    }
    size_t n = z->out_left < (size_t)len ? z->out_left : (size_t)len;
    memcpy(buf, z->window + z->out_at, n);
    z->out_at += n;
    z->out_left -= n;
    return (int)n;
}

static void usb_api_payload_timeout_error(const char *name, size_t read, size_t expected)
{
    char message[96];
    snprintf(message, sizeof(message), "payload read timed out (%u/%u bytes)",
             (unsigned)read, (unsigned)expected);
    usb_api_error(name, ESP_ERR_TIMEOUT, message);
}

static void usb_api_payload_text(const char *name, const char *text)
{
    size_t len = text ? strlen(text) : 0;
    printf("%s %s %u text\n", USB_API_BEGIN, name, (unsigned)len);
    if (len > 0) {
        fwrite(text, 1, len, stdout);
    }
    printf("\n%s %s\n", USB_API_END, name);
    fflush(stdout);
}

static size_t usb_api_base64_encode(const uint8_t *src, size_t len, char *dst)
{
    static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t out = 0;
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = (uint32_t)src[i] << 16;
        bool has_b = i + 1 < len;
        bool has_c = i + 2 < len;
        if (has_b) v |= (uint32_t)src[i + 1] << 8;
        if (has_c) v |= src[i + 2];
        dst[out++] = alphabet[(v >> 18) & 0x3F];
        dst[out++] = alphabet[(v >> 12) & 0x3F];
        dst[out++] = has_b ? alphabet[(v >> 6) & 0x3F] : '=';
        dst[out++] = has_c ? alphabet[v & 0x3F] : '=';
    }
    dst[out] = '\0';
    return out;
}

static void usb_api_payload_base64(const char *name, const uint8_t *data, size_t len,
                                   const char *metadata)
{
    char encoded[((FOS_USB_API_RAW_CHUNK + 2) / 3) * 4 + 1];
    printf("%s %s %u base64%s%s\n", USB_API_BEGIN, name, (unsigned)len,
           metadata && metadata[0] ? " " : "", metadata && metadata[0] ? metadata : "");
    for (size_t off = 0; off < len; off += FOS_USB_API_RAW_CHUNK) {
        size_t chunk = len - off;
        if (chunk > FOS_USB_API_RAW_CHUNK) chunk = FOS_USB_API_RAW_CHUNK;
        size_t encoded_len = usb_api_base64_encode(data + off, chunk, encoded);
        fwrite(encoded, 1, encoded_len, stdout);
        fputc('\n', stdout);
    }
    printf("%s %s\n", USB_API_END, name);
    fflush(stdout);
}

static int cmd_usb_api(int argc, char **argv)
{
    if (argc < 2) {
        printf("usage: usb_api <status|image|render|reload|scenes-sync|upload-scenes|scenes-deflated|scene-list|scene-get|scene-put|scene-delete|scene|scene-payload|ota|scene-state|logs|set|wifi|wifi-scan|restart|factory-reset|list-assets|remount-sd|format-sd> ...\n");
        return 1;
    }

    const char *subcommand = argv[1];
    if (strcmp(subcommand, "status") == 0) {
        char *json = fos_http_status_json();
        if (!json) {
            usb_api_error(subcommand, ESP_ERR_NO_MEM, "status json allocation failed");
            return 1;
        }
        usb_api_payload_text(subcommand, json);
        free(json);
        return 0;
    }

    if (strcmp(subcommand, "scene-state") == 0) {
        usb_api_payload_text(subcommand, frameos_nim_scene_state_json());
        return 0;
    }

    if (strcmp(subcommand, "image") == 0) {
        uint8_t *bmp = NULL;
        size_t bmp_len = 0;
        char scene_id[128];
        scene_id[0] = '\0';
        esp_err_t err = fos_http_preview_bmp_alloc(&bmp, &bmp_len, scene_id, sizeof(scene_id));
        if (err != ESP_OK) {
            const char *reason = "image unavailable";
            if (err == ESP_ERR_NOT_FOUND) {
                reason = strcmp(fos_client_snapshot_mode(), "hash-only") == 0
                    ? "panel image is rendered, but preview snapshot was not retained"
                    : "no preview rendered yet";
            }
            usb_api_error(subcommand, err, reason);
            return 1;
        }
        char metadata[160];
        snprintf(metadata, sizeof(metadata), "scene=%s", scene_id);
        usb_api_payload_base64(subcommand, bmp, bmp_len, metadata);
        free(bmp);
        return 0;
    }

    if (strcmp(subcommand, "render") == 0) {
        fos_client_render_fresh();
        usb_api_ok(subcommand);
        return 0;
    }

    if (strcmp(subcommand, "reload") == 0 || strcmp(subcommand, "scenes-sync") == 0) {
        fos_scenes_request_sync();
        fos_client_render_now();
        usb_api_ok(subcommand);
        return 0;
    }

    if (strcmp(subcommand, "ota") == 0) {
        esp_err_t err = fos_ota_request(NULL);
        if (err == ESP_OK) {
            usb_api_ok(subcommand);
            return 0;
        }
        usb_api_error(subcommand, err, "ota request failed");
        return 1;
    }

    if (strcmp(subcommand, "scene") == 0) {
        if (argc < 3) {
            usb_api_error(subcommand, ESP_ERR_INVALID_ARG, "missing scene id");
            return 1;
        }
        esp_err_t err = fos_scenes_select(argv[2]);
        if (err != ESP_OK) {
            usb_api_error(subcommand, err, "scene select failed");
            return 1;
        }
        fos_client_render_now();
        usb_api_ok(subcommand);
        return 0;
    }

    if (strcmp(subcommand, "scene-payload") == 0) {
        if (argc < 3) {
            usb_api_error(subcommand, ESP_ERR_INVALID_ARG, "missing byte length");
            return 1;
        }
        size_t len = (size_t)strtoul(argv[2], NULL, 10);
        if (len == 0 || len >= FOS_USB_API_MAX_SCENE_ID) {
            usb_api_error(subcommand, ESP_ERR_INVALID_SIZE, "bad scene id length");
            return 1;
        }
        char scene_id[FOS_USB_API_MAX_SCENE_ID];
        usb_api_ready(subcommand);
        size_t bytes_read = 0;
        if (!usb_api_read_exact((uint8_t *)scene_id, len, &bytes_read)) {
            usb_api_payload_timeout_error(subcommand, bytes_read, len);
            return 1;
        }
        scene_id[len] = '\0';
        esp_err_t err = fos_scenes_select(scene_id);
        if (err != ESP_OK) {
            usb_api_error(subcommand, err, "scene select failed");
            return 1;
        }
        fos_client_render_now();
        usb_api_ok(subcommand);
        return 0;
    }

    if (strcmp(subcommand, "set") == 0) {
        /* Machine-framed config write: same implementation as the human
         * `set` command, with an OK/ERROR marker the browser can await
         * instead of scraping free-form console text. */
        if (argc < 4) {
            usb_api_error(subcommand, ESP_ERR_INVALID_ARG, "usage: set <key> <value...>");
            return 1;
        }
        int rc = cmd_set(argc - 1, argv + 1);
        if (rc == 0) {
            usb_api_ok(subcommand);
        } else {
            usb_api_error(subcommand, ESP_FAIL, "set failed (see console output)");
        }
        return rc;
    }

    if (strcmp(subcommand, "wifi") == 0) {
        if (argc < 3) {
            usb_api_error(subcommand, ESP_ERR_INVALID_ARG, "usage: wifi <ssid> [pass]");
            return 1;
        }
        fos_config_t *config = fos_config();
        strlcpy(config->wifi_ssid, argv[2], sizeof(config->wifi_ssid));
        strlcpy(config->wifi_pass, argc >= 4 ? argv[3] : "", sizeof(config->wifi_pass));
        if (fos_config_save() != ESP_OK) {
            usb_api_error(subcommand, ESP_FAIL, "persist failed");
            return 1;
        }
        usb_api_ok(subcommand);
        fflush(stdout);
        vTaskDelay(pdMS_TO_TICKS(250)); /* let the marker flush */
        fos_restart_notice("Restarting...");
        esp_restart();
        return 0;
    }

    if (strcmp(subcommand, "wifi-scan") == 0) {
        wifi_ap_record_t records[20] = {0};
        uint16_t total = 0;
        wifi_mode_t mode = WIFI_MODE_NULL;
        esp_err_t err = esp_wifi_get_mode(&mode);
        /* scan_only suppresses the auto-reconnect for the whole window —
         * otherwise the STA races the scan ("STA is connecting"). */
        fos_wifi_set_scan_only(true);
        if (err == ESP_OK && mode == WIFI_MODE_AP) {
            err = esp_wifi_set_mode(WIFI_MODE_APSTA);
            if (err == ESP_OK) vTaskDelay(pdMS_TO_TICKS(200));
        }
        if (err == ESP_OK) {
            esp_wifi_disconnect();
            vTaskDelay(pdMS_TO_TICKS(200));
            wifi_scan_config_t scan_config = { .show_hidden = true };
            err = esp_wifi_scan_start(&scan_config, true);
        }
        fos_wifi_set_scan_only(false);
        uint16_t count = 0;
        if (err == ESP_OK) {
            esp_wifi_scan_get_ap_num(&total);
            count = total > 20 ? 20 : total;
            err = esp_wifi_scan_get_ap_records(&count, records);
            if (err != ESP_OK) esp_wifi_clear_ap_list();
        }
        esp_wifi_connect(); /* resume the STA link the scan dropped */
        if (err != ESP_OK) {
            usb_api_error(subcommand, err, "wifi scan failed");
            return 1;
        }
        cJSON *msg = cJSON_CreateObject();
        cJSON *networks = msg ? cJSON_AddArrayToObject(msg, "networks") : NULL;
        if (networks) {
            for (uint16_t i = 0; i < count; i++) {
                cJSON *net = cJSON_CreateObject();
                if (!net) break;
                cJSON_AddStringToObject(net, "ssid", (const char *)records[i].ssid);
                cJSON_AddNumberToObject(net, "rssi", records[i].rssi);
                cJSON_AddNumberToObject(net, "channel", records[i].primary);
                cJSON_AddStringToObject(net, "auth", auth_mode_name(records[i].authmode));
                cJSON_AddItemToArray(networks, net);
            }
            cJSON_AddNumberToObject(msg, "total", total);
        }
        char *json = networks ? cJSON_PrintUnformatted(msg) : NULL;
        cJSON_Delete(msg);
        if (!json) {
            usb_api_error(subcommand, ESP_ERR_NO_MEM, "scan json allocation failed");
            return 1;
        }
        usb_api_payload_text(subcommand, json);
        cJSON_free(json);
        return 0;
    }

    if (strcmp(subcommand, "restart") == 0) {
        usb_api_ok(subcommand);
        fflush(stdout);
        vTaskDelay(pdMS_TO_TICKS(250));
        fos_restart_notice("Restarting...");
        esp_restart();
        return 0;
    }

    if (strcmp(subcommand, "factory-reset") == 0) {
        usb_api_ok(subcommand);
        fflush(stdout);
        vTaskDelay(pdMS_TO_TICKS(250));
        fos_scenes_wipe_state();
        fos_config_erase();
        esp_restart();
        return 0;
    }

    if (strcmp(subcommand, "logs") == 0) {
        frameos_log_entry_t *entries = calloc(FOS_NIM_LOG_RING_CAP, sizeof(*entries));
        if (!entries) {
            usb_api_error(subcommand, ESP_ERR_NO_MEM, "log snapshot allocation failed");
            return 1;
        }
        size_t count = frameos_nim_log_recent(entries, FOS_NIM_LOG_RING_CAP);
        printf("%s %s %u text\n", USB_API_BEGIN, subcommand, (unsigned)count);
        for (size_t i = 0; i < count; i++) {
            if (entries[i].timestamp > 1e9) {
                printf("%.0f %s\n", entries[i].timestamp, entries[i].line);
            } else {
                printf("- %s\n", entries[i].line);
            }
            free(entries[i].line);
        }
        free(entries);
        printf("%s %s\n", USB_API_END, subcommand);
        fflush(stdout);
        return 0;
    }

    /* Explicit SD maintenance — see cmd_sd. Never triggered automatically. */
    if (strcmp(subcommand, "remount-sd") == 0 || strcmp(subcommand, "format-sd") == 0) {
        bool format = strcmp(subcommand, "format-sd") == 0;
        esp_err_t err = format ? fos_assets_sd_format() : fos_assets_sd_remount();
        if (err != ESP_OK) {
            const char *detail = fos_assets_sd_last_error();
            usb_api_error(subcommand, err, (detail && detail[0]) ? detail : "sd action failed");
            return 1;
        }
        usb_api_ok(subcommand);
        return 0;
    }

    if (strcmp(subcommand, "list-assets") == 0) {
        cJSON *msg = cJSON_CreateObject();
        cJSON *assets = msg ? cJSON_AddArrayToObject(msg, "assets") : NULL;
        bool truncated = false;
        bool ok = assets && fos_assets_list_json(assets, &truncated);
        if (ok && truncated) cJSON_AddBoolToObject(msg, "truncated", true);
        if (ok) cJSON_AddBoolToObject(msg, "mounted", fos_assets_available());
        char *json = ok ? cJSON_PrintUnformatted(msg) : NULL;
        cJSON_Delete(msg);
        if (!json) {
            usb_api_error(subcommand, ESP_ERR_NO_MEM, "asset list allocation failed");
            return 1;
        }
        usb_api_payload_text(subcommand, json);
        cJSON_free(json);
        return 0;
    }

    /* scenes-deflated <set|put> <inflated bytes> <bytes>: a JSON array of
     * scenes in a zlib stream (its Adler-32 checks what came). `set` is
     * upload-scenes' whole set, of any size /state has room for: past
     * FOS_SCENES_HELD_MAX_BYTES inflated it goes into the store as it is
     * inflated (firmware before 2026-12-05 refuses it, "bad upload length",
     * before READY). `put` adds or replaces these scenes as one change and
     * keeps the rest, at most FOS_SCENES_HELD_MAX_BYTES inflated.
     * Scenes are text that deflates to about a third, and the console reads
     * 11.5 KB a second at 115200 baud: 105 scenes (4.2 MB) were six minutes
     * on the wire alone, and a put a scene wrote the index once a scene (the
     * browser flasher on the reTerminal Sticky, 2026-11-25). Firmware without
     * it answers "unknown subcommand" before READY, and a host sends
     * upload-scenes and scene-put instead. */
    if (strcmp(subcommand, "scenes-deflated") == 0) {
        bool set = argc >= 5 && strcmp(argv[2], "set") == 0;
        if (argc < 5 || (!set && strcmp(argv[2], "put") != 0)) {
            usb_api_error(subcommand, ESP_ERR_INVALID_ARG, "usage: scenes-deflated <set|put> <inflated bytes> <bytes>");
            return 1;
        }
        size_t inflated = (size_t)strtoul(argv[3], NULL, 10);
        size_t len = (size_t)strtoul(argv[4], NULL, 10);
        bool stream = inflated > FOS_SCENES_HELD_MAX_BYTES;
        if (inflated == 0 || (stream && !set) || len == 0 || len > FOS_USB_API_MAX_UPLOAD) {
            usb_api_error(subcommand, ESP_ERR_INVALID_SIZE, "bad upload length");
            return 1;
        }
        esp_err_t err = stream ? fos_scenes_room_for_set(inflated) : ESP_OK;
        const char *detail = fos_scenes_last_error();
        if (err != ESP_OK) {
            usb_api_error(subcommand, err, detail[0] ? detail : "no room on /state");
            return 1;
        }
        if (stream) {
            uint8_t *body = fos_big_malloc(len);
            usb_inflate_t *z = body ? fos_big_malloc(sizeof(*z)) : NULL;
            if (!z) {
                free(body);
                usb_api_error(subcommand, ESP_ERR_NO_MEM, "upload allocation failed");
                return 1;
            }
            usb_api_ready(subcommand);
            size_t bytes_read = 0;
            if (!usb_api_read_exact(body, len, &bytes_read)) {
                free(z);
                free(body);
                usb_api_payload_timeout_error(subcommand, bytes_read, len);
                return 1;
            }
            tinfl_init(&z->inflater);
            z->in = body;
            z->in_left = len;
            z->at = z->out_at = z->out_left = z->stored = 0;
            z->status = TINFL_STATUS_HAS_MORE_OUTPUT;
            err = fos_scenes_set_streamed(usb_inflate_read, z, inflated);
            free(z);
            free(body);
            detail = fos_scenes_last_error();
            if (err != ESP_OK) {
                usb_api_error(subcommand, err, detail[0] ? detail : "scene upload failed");
                return 1;
            }
            fos_client_render_now();
            usb_api_ok(subcommand);
            return 0;
        }
        uint8_t *body = fos_big_malloc(len);
        char *json = body ? fos_big_malloc(inflated + 1) : NULL;
        /* ~11 KB of tables: never on this task's stack. */
        tinfl_decompressor *inflater = json ? fos_big_malloc(sizeof(*inflater)) : NULL;
        if (!inflater) {
            free(json);
            free(body);
            usb_api_error(subcommand, ESP_ERR_NO_MEM, "upload allocation failed");
            return 1;
        }
        usb_api_ready(subcommand);
        size_t bytes_read = 0;
        bool read = usb_api_read_exact(body, len, &bytes_read);
        size_t in_size = len, out_size = inflated;
        tinfl_status status = TINFL_STATUS_FAILED;
        if (read) {
            tinfl_init(inflater);
            status = tinfl_decompress(inflater, body, &in_size, (mz_uint8 *)json, (mz_uint8 *)json, &out_size,
                                      TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
        }
        free(inflater);
        free(body);
        if (!read) {
            free(json);
            usb_api_payload_timeout_error(subcommand, bytes_read, len);
            return 1;
        }
        if (status != TINFL_STATUS_DONE || out_size != inflated) {
            free(json);
            usb_api_error(subcommand, ESP_ERR_INVALID_CRC, "payload does not inflate to its length");
            return 1;
        }
        json[inflated] = '\0';
        err = set ? fos_http_store_uploaded_scenes_payload(json, inflated)
                  : fos_scenes_put_many(json, inflated, FOS_SCENES_SOURCE_LOCAL);
        free(json);
        if (err != ESP_OK) {
            detail = fos_scenes_last_error();
            usb_api_error(subcommand, err, detail[0] ? detail : "scene upload failed");
            return 1;
        }
        if (set) fos_client_render_now();
        usb_api_ok(subcommand);
        return 0;
    }

    /* upload-scenes <len>: the whole set. scene-put <len> [activate]: one
     * scene added or replaced, the rest of the frame's scenes not read,
     * written or sent; rendered only when it shows (activate shows it). */
    bool scene_put = strcmp(subcommand, "scene-put") == 0;
    if (scene_put || strcmp(subcommand, "upload-scenes") == 0) {
        if (argc < 3) {
            usb_api_error(subcommand, ESP_ERR_INVALID_ARG, "missing byte length");
            return 1;
        }
        size_t len = (size_t)strtoul(argv[2], NULL, 10);
        if (len == 0 || len > FOS_USB_API_MAX_UPLOAD) {
            usb_api_error(subcommand, ESP_ERR_INVALID_SIZE, "bad upload length");
            return 1;
        }
        uint8_t *body = fos_big_malloc(len + 1);
        if (!body) body = malloc(len + 1);
        if (!body) {
            usb_api_error(subcommand, ESP_ERR_NO_MEM, "upload allocation failed");
            return 1;
        }
        usb_api_ready(subcommand);
        size_t bytes_read = 0;
        if (!usb_api_read_exact(body, len, &bytes_read)) {
            free(body);
            usb_api_payload_timeout_error(subcommand, bytes_read, len);
            return 1;
        }
        body[len] = '\0';
        char scene_id[FOS_USB_API_MAX_SCENE_ID];
        bool activate = scene_put && argc >= 4 && strcmp(argv[3], "activate") == 0;
        /* Shown at once: written as fast as flash goes, not paced around renders. */
        esp_err_t err = scene_put ? fos_scenes_put((const char *)body, len, FOS_SCENES_SOURCE_LOCAL, activate,
                                                   scene_id, sizeof(scene_id))
                                  : fos_http_store_uploaded_scenes_payload((const char *)body, len);
        free(body);
        if (err != ESP_OK) {
            const char *detail = fos_scenes_last_error();
            usb_api_error(subcommand, err, (detail && detail[0]) ? detail : "scene upload failed");
            return 1;
        }
        if (activate) fos_scenes_select(scene_id);
        if (activate || !scene_put) fos_client_render_now();
        usb_api_ok(subcommand);
        return 0;
    }

    /* scene-list, scene-get <id>, scene-delete <id>: one scene at a time. */
    bool scene_get = strcmp(subcommand, "scene-get") == 0;
    bool scene_delete = strcmp(subcommand, "scene-delete") == 0;
    if (scene_get || scene_delete || strcmp(subcommand, "scene-list") == 0) {
        if ((scene_get || scene_delete) && argc < 3) {
            usb_api_error(subcommand, ESP_ERR_INVALID_ARG, "missing scene id");
            return 1;
        }
        if (scene_delete) {
            esp_err_t err = fos_scenes_delete(argv[2], FOS_SCENES_SOURCE_LOCAL);
            if (err != ESP_OK) {
                usb_api_error(subcommand, err, fos_scenes_last_error());
                return 1;
            }
            usb_api_ok(subcommand);
            return 0;
        }
        size_t len = 0;
        char *json = scene_get ? fos_scenes_get_json(argv[2], &len) : fos_scenes_list_json();
        if (!json) {
            usb_api_error(subcommand, ESP_ERR_NOT_FOUND, "no such scene");
            return 1;
        }
        usb_api_payload_text(subcommand, json);
        free(json);
        return 0;
    }

    usb_api_error(subcommand, ESP_ERR_NOT_SUPPORTED, "unknown subcommand");
    return 1;
}

static int cmd_restart(int argc, char **argv)
{
    fos_restart_notice("Restarting...");
    esp_restart();
    return 0;
}

static int cmd_factory_reset(int argc, char **argv)
{
    /* State first (scenes and their secrets, schedule, cached payloads),
     * then the NVS config with the device key. README: "erases all cloud
     * state" — the SD card is the owner's and stays. */
    fos_scenes_wipe_state();
    fos_config_erase();
    printf("config and /state erased, restarting...\n");
    esp_restart();
    return 0;
}

/* `beep [hz] [ms]`: the buzzer on its own, to check the pin without
 * pressing a button. */
/* `bt [pair [seconds]|stop|forget [address]]`: the Bluetooth keyboards and
 * mice (fos_bt.c); `forget` alone forgets every one. */
static int cmd_bt(int argc, char **argv)
{
    if (argc > 1 && strcmp(argv[1], "pair") == 0) {
        long seconds = argc > 2 ? strtol(argv[2], NULL, 10) : 60;
        if (seconds < 1 || seconds > 600) seconds = 60;
        fos_bt_pair((uint32_t)seconds);
        printf("pairing for %ld s: put the keyboard or mouse in pairing mode, then bt connect <address>\n", seconds);
    } else if (argc > 2 && strcmp(argv[1], "connect") == 0) {
        printf(fos_bt_connect(argv[2]) ? "connecting to %s\n" : "%s was not found: bt pair, then bt to list\n", argv[2]);
    } else if (argc > 1 && strcmp(argv[1], "stop") == 0) {
        fos_bt_pair(0);
    } else if (argc > 2 && strcmp(argv[1], "forget") == 0) {
        printf(fos_bt_forget_one(argv[2]) ? "%s forgotten\n" : "nothing known as %s\n", argv[2]);
    } else if (argc > 1 && strcmp(argv[1], "forget") == 0) {
        fos_bt_forget();
        printf("every bonded device forgotten\n");
    } else if (argc > 1) {
        printf("usage: bt [pair [seconds]|connect <address>|stop|forget [address]]\n");
        return 1;
    }
    fos_bt_print_status();
    return 0;
}

static int cmd_beep(int argc, char **argv)
{
    fos_config_t *config = fos_config();
    if (!fos_buzzer_sounds()) {
        printf("no buzzer_pin set, no codec speaker, LED or motor\n");
        return 1;
    }
    long freq_hz = argc > 1 ? strtol(argv[1], NULL, 10) : (long)config->buzzer_tone_hz;
    long duration_ms = argc > 2 ? strtol(argv[2], NULL, 10) : 200;
    if (freq_hz < FOS_BUZZER_TONE_HZ_MIN || freq_hz > FOS_BUZZER_TONE_HZ_MAX || duration_ms < 1 ||
        duration_ms > 5000) {
        printf("usage: beep [hz] [ms]\n");
        return 1;
    }
    fos_buzzer_tone((uint32_t)freq_hz, (uint32_t)duration_ms);
    return 0;
}

/* `led [on|off|blink]`: the status LED on its own, to check the pin and the
 * polarity without pressing a button. `blink` is three short flashes. */
static int cmd_led(int argc, char **argv)
{
    fos_config_t *config = fos_config();
    if (config->led_pin < 0) {
        printf("no led_pin set (set led_pin 6; set led_type gpio_inverted)\n");
        return 1;
    }
    if (!fos_led_present()) {
        printf("led: GPIO %d refused, see the boot log\n", (int)config->led_pin);
        return 1;
    }
    const char *what = argc > 1 ? argv[1] : "blink";
    if (strcmp(what, "on") == 0) fos_led_set(true);
    else if (strcmp(what, "off") == 0) fos_led_set(false);
    else if (strcmp(what, "blink") == 0) {
        for (int i = 0; i < 3; i++) {
            fos_led_set(true);
            vTaskDelay(pdMS_TO_TICKS(120));
            fos_led_set(false);
            vTaskDelay(pdMS_TO_TICKS(120));
        }
    } else {
        printf("usage: led [on|off|blink]\n");
        return 1;
    }
    return 0;
}

/* UTC, by hand: ctime() would pull newlib's asctime and with it the 9 KB
 * integer printf this image otherwise does without. */
static void print_utc(const char *label, time_t t)
{
    struct tm tm_utc;
    gmtime_r(&t, &tm_utc);
    printf("%s%04d-%02d-%02d %02d:%02d:%02d UTC", label, tm_utc.tm_year + 1900, tm_utc.tm_mon + 1,
           tm_utc.tm_mday, tm_utc.tm_hour, tm_utc.tm_min, tm_utc.tm_sec);
}

/* The climate sensor's reading, in hundredths (docs/climate.md). */
static int cmd_climate(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    int celsius = 0, humidity = 0;
    esp_err_t err = fos_climate_read(&celsius, &humidity);
    if (err != ESP_OK) {
        printf("climate: %s\n", esp_err_to_name(err));
        return 1;
    }
    printf("climate: %d centi-C %d centi-%%RH\n", celsius, humidity);
    return 0;
}

static int cmd_imu(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    int x = 0, y = 0, z = 0;
    if (!fos_imu_present()) {
        printf("imu: none\n");
        return 1;
    }
    esp_err_t err = fos_imu_read(&x, &y, &z);
    if (err != ESP_OK) {
        printf("imu: read failed: %s\n", esp_err_to_name(err));
        return 1;
    }
    /* The chip's own reading, and gravity along the picture as it shows now:
     * held upright it says y=+1000, lying face up z=-1000. A board whose
     * map is wrong says otherwise: `set imu_axes` (docs/accelerometer.md). */
    const fos_config_t *config = fos_config();
    printf("imu: %s x=%d y=%d z=%d mg (the chip's axes)\n", fos_imu_chip(), x, y, z);
    int g[3];
    if (fos_imu_gravity(&g[0], &g[1], &g[2])) {
        printf("gravity: x=%d y=%d z=%d mg along the picture at rotate %u\n", g[0], g[1], g[2],
               (unsigned)fos_rotation());
    }
    printf("axes: %s%s\n", config->imu_axes[0] ? config->imu_axes : fos_imu_board_axes(config->hardware_preset),
           config->imu_axes[0] ? " (imu_axes)" : " (the board's)");
    printf("position: %s, upright at %d, auto_rotate %s\n",
           fos_imu_position() >= 0 ? fos_motion_position_name((fos_position_t)fos_imu_position()) : "not yet",
           fos_imu_upright_rotate(), config->auto_rotate ? "on" : "off");
    return 0;
}

/* `i2c [sync]`: probe the configured buses again and say what answered,
 * with the clock's and the charger's readings. `sync` writes the system
 * time to the clock first (what an SNTP sync does) and says how it went. */
static int cmd_i2c(int argc, char **argv)
{
    fos_config_t *config = fos_config();
    if (config->i2c_bus_count == 0) {
        printf("no i2c_buses set (set i2c_buses sda=19,scl=20;sda=39,scl=40)\n");
        return 1;
    }
    if (argc > 1 && strcmp(argv[1], "sync") == 0) {
        esp_err_t sync_err = fos_rtc_store_time();
        printf("rtc sync: %s (0x%x)\n", sync_err == ESP_OK ? "written" : esp_err_to_name(sync_err),
               (unsigned)sync_err);
        print_utc("system clock: ", time(NULL));
        printf("\n");
    }
    esp_err_t err = fos_i2c_init();
    char summary[128];
    fos_i2c_summary(summary, sizeof(summary));
    printf("i2c: %s%s%s\n", summary, err != ESP_OK ? " - " : "", err != ESP_OK ? esp_err_to_name(err) : "");
    if (fos_rtc_present()) {
        uint8_t regs[FOS_RTC_TIME_LEN];
        time_t rtc_time;
        if (fos_i2c_read(FOS_I2C_PCF8563, fos_rtc_time_reg(fos_rtc_chip()), regs, sizeof(regs)) == ESP_OK) {
            if (fos_rtc_decode(regs, &rtc_time)) {
                time_t now = time(NULL);
                print_utc("rtc:  ", rtc_time);
                printf(" (system clock %+lld s)\n", (long long)(now - rtc_time));
            } else {
                printf("rtc:  not set (integrity flag)\n");
            }
        }
    }
    fos_charger_status_t charger;
    if (fos_charger_present() && fos_charger_read(&charger) == ESP_OK) {
        printf("charger: usb_power=%d charging=%d charge_done=%d vbus_stat=%u chrg_stat=%u\n",
               (int)charger.usb_power, (int)charger.charging, (int)charger.charge_done,
               (unsigned)charger.vbus_stat, (unsigned)charger.chrg_stat);
    }
    fos_gauge_status_t gauge;
    if (fos_gauge_present() && fos_gauge_read(&gauge) == ESP_OK) {
        printf("gauge: %s %d mV soc=%d%% current=%d mA present=%d discharging=%d charging=%d full=%d\n",
               fos_gauge_chip_name(), gauge.mv, gauge.pct, gauge.current_ma, (int)gauge.present,
               (int)gauge.discharging, (int)gauge.charging, (int)gauge.full);
    }
    /* The capacity the gauge counts against: one that is not the cell's is a
     * gauge on TI's defaults, which never had its cell's profile or lost it
     * with the cell's power. */
    uint16_t design = 0, full = 0;
    if (fos_gauge_bq27220_capacity(&design, &full) == ESP_OK) {
        printf("bq27220: design capacity %u, full charge capacity %u\n", design, full);
    }
    uint8_t axp[8];
    if (fos_gauge_axp2101_raw(axp) == ESP_OK) {
        printf("axp2101: reg00=%02x reg01=%02x reg18=%02x reg30=%02x reg34=%02x reg35=%02x reg68=%02x regA4=%02x\n",
               axp[0], axp[1], axp[2], axp[3], axp[4], axp[5], axp[6], axp[7]);
    }
    return 0;
}

/* `touch`: the touch panel's controller and the last point it reported, the
 * bench check that the GT911 is wired and which way its axes run. */
static int cmd_touch(int argc, char **argv)
{
    if (argc >= 6 && strcmp(argv[1], "drag") == 0) {
        /* `touch drag <x0> <y0> <x1> <y1> [ms] [amp] [waves]`: a finger moved
         * through the touch task (a drawing scene's stroke, timed). */
        esp_err_t err = fos_touch_inject_drag(atoi(argv[2]), atoi(argv[3]), atoi(argv[4]), atoi(argv[5]),
                                              argc >= 7 ? atoi(argv[6]) : 1000, argc >= 8 ? atoi(argv[7]) : 0,
                                              argc >= 9 ? atoi(argv[8]) : 0);
        printf("touch drag: %s\n", err == ESP_OK ? "started" : esp_err_to_name(err));
        return err == ESP_OK ? 0 : 1;
    }
    if (argc >= 4 && strcmp(argv[1], "tap") == 0) {
        /* `touch tap <x> <y> [ms]`: a finger at that panel pixel, through the
         * touch task as the glass's own would be (the bench's press timing),
         * and when it was seen and lit. */
        int hold_ms = argc >= 5 ? atoi(argv[4]) : 80;
        esp_err_t err = fos_touch_inject(atoi(argv[2]), atoi(argv[3]), hold_ms);
        if (err != ESP_OK) {
            printf("touch tap: %s\n", esp_err_to_name(err));
            return 1;
        }
        int64_t start_us = esp_timer_get_time(), seen_us = 0, lit_us = 0;
        while (esp_timer_get_time() - start_us < (int64_t)hold_ms * 1000 + 100000) {
            vTaskDelay(pdMS_TO_TICKS(10));
            fos_touch_press_times(&seen_us, &lit_us);
            if (lit_us) break;
        }
        printf("touch tap: seen %lld us, lit %lld us after the touch\n",
               seen_us ? (long long)(seen_us - start_us) : -1LL, lit_us ? (long long)(lit_us - start_us) : -1LL);
        return 0;
    }
    fos_touch_print_status();
    return 0;
}

/* `lcd [reset | pclk <MHz>]`: how steadily an RGB LCD scans out (frames
 * off schedule since the last reset, the worst one), and a pixel clock to
 * try live — the bench's way to find the fastest clock the shared
 * flash/PSRAM bus can feed on a board. Not stored. On a QSPI AMOLED, what
 * its pushes cost: the bus time, the compares, and the presents that waited
 * for the push before them. */
static int cmd_lcd(int argc, char **argv)
{
    if (!fos_display_is_lcd()) {
        printf("lcd: the panel is not an LCD\n");
        return 1;
    }
    bool reset_stats = argc >= 2 && strcmp(argv[1], "reset") == 0;
    fos_lcd_qspi_stats_t q;
    if (fos_lcd_qspi_stats(&q, reset_stats)) {
        uint32_t n = q.pushes ? q.pushes : 1, p = q.presents ? q.presents : 1;
        printf("lcd: qspi %.0f MHz, %lu presents, %lu pushes (%.1f ms each, worst %.1f ms, last %lux%lu at %lu,%lu), "
               "compare %.1f ms each, %lu waits for the job before (%.1f ms each), %llu KB sent, push stack %lu free%s\n",
               q.spi_hz / 1e6, (unsigned long)q.presents, (unsigned long)q.pushes, q.push_us / 1000.0 / n,
               q.max_us / 1000.0, (unsigned long)q.last_box[2], (unsigned long)q.last_box[3],
               (unsigned long)q.last_box[0], (unsigned long)q.last_box[1], q.compare_us / 1000.0 / p,
               (unsigned long)q.waits, q.waits ? q.waited_us / 1000.0 / q.waits : 0.0,
               (unsigned long long)(q.bytes / 1024), (unsigned long)q.push_stack_free, reset_stats ? " (reset)" : "");
        return 0;
    }
    if (argc >= 3 && strcmp(argv[1], "pclk") == 0) {
        double mhz = atof(argv[2]);
        esp_err_t err = fos_lcd_st7701s_set_pclk((uint32_t)(mhz * 1000000.0));
        printf("lcd: pclk %.2f MHz: %s\n", mhz, err == ESP_OK ? "ok" : esp_err_to_name(err));
        return err == ESP_OK ? 0 : 1;
    }
    bool reset = argc >= 2 && strcmp(argv[1], "reset") == 0;
    fos_lcd_st7701s_stats_t st;
    if (!fos_lcd_st7701s_stats(&st, reset)) {
        printf("lcd: not running\n");
        return 1;
    }
    printf("lcd: pclk %.2f MHz, frame %lu us (%.1f fps), %lu frames, %lu dropped, %lu late refills (slack %lu us), "
           "worst %lu us%s\n",
           st.pclk_hz / 1e6, (unsigned long)st.frame_us, st.frame_us ? 1e6 / st.frame_us : 0.0,
           (unsigned long)st.frames, (unsigned long)st.glitches, (unsigned long)st.late_refills,
           (unsigned long)st.slack_us, (unsigned long)st.max_deviation_us, reset ? " (reset)" : "");
    if (st.updating_count) {
        printf("lcd: \"Updating\" up for %lu scene store(s), the last %lu ms%s\n",
               (unsigned long)st.updating_count, (unsigned long)st.updating_ms,
               st.updating_now ? " so far" : "");
    }
    for (int i = 0; i < st.recent_count; i++) {
        printf("lcd:   late frame %lld ms ago, %lu us off\n", (long long)((st.now_us - st.recent[i].at_us) / 1000),
               (unsigned long)st.recent[i].deviation_us);
    }
    return 0;
}

/* `audio`: what the sound player plays and how it goes (late buffers, the
 * decoder's time a frame, what each sound has read ahead); `audio play
 * <url|path>` plays one on the bench (no scene's, in the
 * background), `audio stop` ends it, `audio level <source> <0..100>` is the
 * frame page's level for a source (docs/audio.md "ESP32"). */
static int cmd_audio(int argc, char **argv)
{
    if (argc >= 3 && strcmp(argv[1], "play") == 0) {
        fos_play_args_t args = {.scene = "", .key = "bench", .src = argv[2], .storage = "assets",
                                .background = true, .volume = 1.0f};
        fos_play_view_t view;
        int32_t id = fos_player_play(&args, &view);
        printf("audio: %s (id %ld)%s%s\n", id ? "playing" : "not played", (long)id, view.error[0] ? ": " : "",
               view.error);
        return id ? 0 : 1;
    }
    if (argc >= 2 && strcmp(argv[1], "stop") == 0) {
        fos_play_view_t view;
        int32_t id = fos_player_find("", "bench", &view);
        return id && fos_player_release(id) ? 0 : 1;
    }
    if (argc >= 4 && strcmp(argv[1], "level") == 0) {
        return fos_player_set_level(argv[2], atoi(argv[3]), false, true) ? 0 : 1;
    }
    fos_player_print_stats();
    return 0;
}

/* `mic [seconds]`: record from the microphone and print how loud it was,
 * the bench check that the PDM pins (or the codec's) are wired
 * (docs/voice-chat.md). A silent room reads a peak in the tens, a voice at
 * arm's length in the thousands, a flat 0 is a microphone that is not there
 * or not powered. */
static int cmd_mic(int argc, char **argv)
{
    fos_config_t *config = fos_config();
    if ((config->mic_pins.clk < 0 || config->mic_pins.data < 0) && !fos_codec_has_mic()) {
        printf("no mic_pins set (set mic_pins clk=42,data=41,pwr=38) and no codec microphone\n");
        return 1;
    }
    if (fos_voice_busy()) {
        printf("a voice session is running\n");
        return 1;
    }
    long seconds = argc > 1 ? strtol(argv[1], NULL, 10) : 2;
    if (seconds < 1 || seconds > 10) {
        printf("usage: mic [seconds 1-10]\n");
        return 1;
    }
    esp_err_t err = fos_mic_start(config->mic_pins.clk, config->mic_pins.data, config->mic_pins.pwr);
    if (err != ESP_OK) {
        printf("microphone failed to start: %s\n", esp_err_to_name(err));
        return 1;
    }
    fos_client_hearing_changed(); /* the recording mark, as for any */
    printf("recording %ld s...\n", seconds);
    int16_t block[512];
    size_t total = 0;
    size_t want = (size_t)seconds * FOS_MIC_BYTES_PER_SECOND;
    int peak = 0;
    uint64_t sum_abs = 0;
    size_t samples = 0;
    while (total < want) {
        size_t got = 0;
        if (fos_mic_read(block, sizeof(block), &got, 500) != ESP_OK || got == 0) break;
        total += got;
        for (size_t i = 0; i < got / 2; i++) {
            int s = block[i] < 0 ? -block[i] : block[i];
            if (s > peak) peak = s;
            sum_abs += (uint64_t)s;
            samples++;
        }
    }
    fos_mic_stop();
    fos_client_hearing_changed();
    /* Mean absolute level, not RMS: integers only, and as good a "is it
     * wired" answer. */
    unsigned level = samples ? (unsigned)(sum_abs / samples) : 0;
    printf("microphone: %u bytes, peak %d, level %u%s\n", (unsigned)total, peak, level,
           total == 0 ? " - nothing came from the I2S DMA" : peak == 0 ? " - flat: no signal" : "");
    return total > 0 ? 0 : 1;
}

/* The pulse waveform's profile on the reTerminal Sticky's SSD2677 glass
 * (docs/epaper-waveforms.md "Pulse"), for the bench: until the next boot. */
static int cmd_pulse(int argc, char **argv)
{
    if (!fos_display_pulsing()) {
        printf("pulse: not on the pulse waveform\n");
        return 1;
    }
    volatile uint8_t *profile = fos_ssd2677_pulse_profile;
    for (int i = 1; i < argc && i <= 5; i++) {
        int value = atoi(argv[i]);
        int least = i == 5 ? 0 : 1;
        int most = i == 5   ? FOS_SSD2677_PULSE_MAX_REST
                   : i == 4 ? FOS_SSD2677_PULSE_MAX_FRAMES
                            : FOS_SSD2677_PULSE_MAX_DRIVES;
        if (value >= least && value <= most) profile[i - 1] = (uint8_t)value;
    }
    printf("pulse: %u to white, %u to black, %u first after a full refresh; %u frames, %u at rest\n", profile[0],
           profile[1], profile[2], profile[3], profile[4]);
    return 0;
}

/* The grey partial's frames on the reTerminal Sticky's SSD2677 glass
 * (docs/epaper-waveforms.md "Grey partial"), for the bench: until the next
 * boot, from the next update. */
static int cmd_grey(int argc, char **argv)
{
    if (!fos_ssd2677_grey_on()) {
        printf("grey: not on the grey partial waveform\n");
        return 1;
    }
    volatile uint8_t *profile = fos_ssd2677_grey_profile;
    static const uint8_t most[5] = {31, 31, 15, 15, 15};
    for (int i = 1; i < argc && i <= 5; i++) {
        int value = atoi(argv[i]);
        if (value >= 1 && value <= most[i - 1]) profile[i - 1] = (uint8_t)value;
    }
    uint8_t vcom = fos_ssd2677_vcom();
    printf("grey: %u frames to black, %u to white, %u to lighten a grey; light grey %u, dark grey %u; VCOM measured "
           "0x%02x%s\n",
           profile[0], profile[1], profile[2], profile[3], profile[4], vcom, vcom ? "" : " (none: 0x24 stands in)");
    int last[5];
    fos_ssd2677_grey_last(last);
    printf("grey: last update sent in %d ms, black and white %d ms, greys %d ms, %d ms in all%s\n", last[0], last[1],
           last[2], last[3], last[4] ? " (halftoned)" : "");
    return 0;
}

static int cmd_help(int argc, char **argv);

/* The commands, found by name in this table. ESP-IDF's registry
 * (esp_console_cmd_register / esp_console_run and its `help`) is not used:
 * `help` parses its two options with argtable3 and getopt_long, and
 * registering a command draws argtable3 in for the hints none of these
 * has, 8 KB of flash for a list of names. Its splitter stays
 * (esp_console_split_argv: quotes and backslashes, as before). */
typedef struct {
    const char *command;
    const char *help;
    int (*func)(int argc, char **argv);
} fos_console_cmd_t;

static const fos_console_cmd_t s_commands[] = {
        {.command = "help", .help = "help [command] — the commands, or one of them", .func = cmd_help},
        {.command = "status", .help = "Show device status", .func = cmd_status},
        {.command = "heapinfo", .help = "Per-region heap breakdown (internal + PSRAM)", .func = cmd_heapinfo},
        {.command = "buttons", .help = "buttons [watch [seconds]] — configured buttons, or find which GPIO a press moves", .func = cmd_buttons},
        {.command = "beep", .help = "beep [hz] [ms] — sound the buzzer", .func = cmd_beep},
        {.command = "bt", .help = "bt [pair [seconds]|connect <address>|stop|forget [address]] — Bluetooth keyboards and mice", .func = cmd_bt},
        {.command = "led", .help = "led [on|off|blink] — the status LED", .func = cmd_led},
        {.command = "climate", .help = "climate — the climate sensor's reading, in hundredths", .func = cmd_climate},
        {.command = "imu", .help = "imu — the accelerometer's reading, in thousandths of g", .func = cmd_imu},
        {.command = "i2c", .help = "i2c [sync] — probe the I2C buses again; the clock, the charger, the gauge; sync writes the clock", .func = cmd_i2c},
        {.command = "touch", .help = "touch [tap <x> <y> [ms] | drag <x0> <y0> <x1> <y1> [ms] [amp] [waves]] — the touch panel's controller and its last point; a finger made up", .func = cmd_touch},
        {.command = "pulse", .help = "pulse [white [black [first [frames [rest]]]]] — the pulse waveform's profile, until the next boot", .func = cmd_pulse},
        {.command = "grey", .help = "grey [black [white [whiten [light [dark]]]]] — the grey partial's frames (until the next boot)", .func = cmd_grey},
        {.command = "lcd", .help = "lcd [reset|pclk <MHz>] — an RGB LCD's scan-out (frames off schedule, the pixel clock), a QSPI AMOLED's pushes", .func = cmd_lcd},
        {.command = "audio", .help = "audio [play <url|path>|stop|level <source> <0..100>] — the sound player", .func = cmd_audio},
        {.command = "mic", .help = "mic [seconds] — record from the microphone and print the level", .func = cmd_mic},
        {.command = "set", .help = "set <key> <value> — persist a config value", .func = cmd_set},
        {.command = "wifi", .help = "wifi <ssid> [pass] — set Wi-Fi and restart", .func = cmd_wifi},
        {.command = "wifi-scan", .help = "Scan visible Wi-Fi networks", .func = cmd_wifi_scan},
        {.command = "render", .help = "Render now", .func = cmd_render},
        {.command = "event", .help = "event <name> [json] — send a scene event by hand (e.g. event button {\"label\":\"A\"})", .func = cmd_event},
        {.command = "display_test", .help = "display_test [bands|black|white|red|green|blue|yellow] — draw direct panel test", .func = cmd_display_test},
        {.command = "sd", .help = "sd [status|remount|format] — SD assets card; format ERASES an unreadable card and is never automatic", .func = cmd_sd},
        {.command = "ota", .help = "ota [downgrade] — check for an OTA update now; `downgrade` lets the next offer be an older release", .func = cmd_ota},
        {.command = "scenes", .help = "Show loaded scenes + sync from backend", .func = cmd_scenes},
        {.command = "scene_state", .help = "Show current interpreted scene state JSON", .func = cmd_scene_state},
        {.command = "scene", .help = "scene <id> — select a loaded scene and render", .func = cmd_scene},
        {.command = "usb_api", .help = "USB API bridge for the browser", .func = cmd_usb_api},
        {.command = "restart", .help = "Reboot", .func = cmd_restart},
        {.command = "factory-reset", .help = "Erase config and the /state partition (scenes, schedule, cached payloads), then reboot; the SD card stays", .func = cmd_factory_reset},
};
#define FOS_CONSOLE_COMMANDS (sizeof(s_commands) / sizeof(s_commands[0]))

static int cmd_help(int argc, char **argv)
{
    bool found = false;
    for (size_t i = 0; i < FOS_CONSOLE_COMMANDS; i++) {
        if (argc > 1 && strcmp(argv[1], s_commands[i].command) != 0) continue;
        printf("%-14s %s\n", s_commands[i].command, s_commands[i].help);
        found = true;
    }
    if (!found) printf("unknown command: %s\n", argv[1]);
    return found ? 0 : 1;
}

/* As many words as esp_console's default took (31 and the NULL after them). */
#define FOS_CONSOLE_MAX_ARGS 32

/* Splits `line` in place and runs its command. ESP_ERR_INVALID_ARG for a
 * line with no word in it, ESP_ERR_NOT_FOUND for a name not in the table:
 * what esp_console_run answered. */
static esp_err_t run_command(char *line, int *cmd_ret)
{
    char *argv[FOS_CONSOLE_MAX_ARGS];
    size_t argc = esp_console_split_argv(line, argv, FOS_CONSOLE_MAX_ARGS);
    if (argc == 0) return ESP_ERR_INVALID_ARG;
    for (size_t i = 0; i < FOS_CONSOLE_COMMANDS; i++) {
        if (strcmp(argv[0], s_commands[i].command) == 0) {
            *cmd_ret = s_commands[i].func((int)argc, argv);
            return ESP_OK;
        }
    }
    return ESP_ERR_NOT_FOUND;
}

static void console_prompt(void)
{
    printf("frameos>");
    fflush(stdout);
}

/* How long a console command holds off deep sleep. Someone is at the other
 * end of the cable — the browser flasher probing `status`, then pushing
 * scenes — and a board that sleeps between two of its commands answers the
 * second one with silence (the E1004 has no VBUS sense, so deep_sleep_on_battery
 * fires on USB power too: it went down right after its first render, mid
 * upload-scenes handshake). Same window as an HTTP mutation. */
#define FOS_CONSOLE_KEEP_AWAKE_MS (3 * 60 * 1000u)

static void run_console_line(char *line)
{
    char *start = line;
    while (*start && isspace((unsigned char)*start)) start++;
    if (!*start) return;

    fos_client_keep_awake_ms(FOS_CONSOLE_KEEP_AWAKE_MS);

    int cmd_ret = 0;
    esp_err_t err = run_command(start, &cmd_ret);
    if (err == ESP_ERR_NOT_FOUND) {
        printf("unknown command: %s\n", start);
    } else if (err == ESP_ERR_INVALID_ARG) {
        /* Empty/whitespace lines are filtered above; treat the rest as parse errors. */
        printf("invalid command: %s\n", start);
    } else if (cmd_ret != 0 && strncmp(start, "usb_api", 7) != 0) {
        printf("command returned %d\n", cmd_ret);
    }
    fflush(stdout);
}

/* One reader task serves every console channel the build has. A command
 * runs on the task that read it; the channel it came from is remembered in
 * s_active_channel for the duration so usb_api payload reads follow it. */
typedef struct {
    fos_console_channel_t channel;
    char line[FOS_CONSOLE_MAX_CMDLINE_LENGTH];
    fos_console_line_t assembler;
} console_line_state_t;

static void console_feed_byte(console_line_state_t *state, uint8_t ch)
{
    if (state->assembler.buf == NULL) {
        state->assembler.buf = state->line;
        state->assembler.cap = sizeof(state->line);
    }
    switch (fos_console_line_feed(&state->assembler, ch)) {
        case FOS_CONSOLE_LINE_READY:
            s_active_channel = state->channel;
            s_line_cr = state->assembler.cr;
            run_console_line(state->line);
            s_line_cr = false;
            s_active_channel = FOS_CONSOLE_CHANNEL_NONE;
            console_prompt();
            break;
        case FOS_CONSOLE_LINE_TOO_LONG:
            printf("command too long (max %u bytes); ignoring the rest of the line\n",
                   (unsigned)(sizeof(state->line) - 1));
            break;
        case FOS_CONSOLE_LINE_DROPPED:
            console_prompt();
            break;
        case FOS_CONSOLE_LINE_NONE:
            break;
    }
}

#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
static esp_err_t console_init_usb_serial_jtag(void);
/* The USB-Serial/JTAG channel's driver goes in only once a host is seen on
 * the native port (fos_usj_attach.h): its rings are 10 KB of internal RAM. */
static fos_usj_attach_t s_usj_attach;

static void console_poll_usb_serial_jtag(void)
{
    static TickType_t last = 0;
    TickType_t now = xTaskGetTickCount();
    if (s_usj_attach.installed || now - last < pdMS_TO_TICKS(FOS_USJ_ATTACH_POLL_MS)) return;
    last = now;
    if (!fos_usj_attach_poll(&s_usj_attach, fos_usb_pads_claimed(), usb_serial_jtag_is_connected())) return;
    esp_err_t err = console_init_usb_serial_jtag();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "usb-serial-jtag console init failed: %s", esp_err_to_name(err));
        return;
    }
    printf("console: a USB host on the native port, usb-serial-jtag channel up\n");
    console_prompt();
}
#endif

static void fos_console_task(void *arg)
{
    (void)arg;
    static const fos_console_channel_t channels[] = {
#if FOS_CONSOLE_HAS_UART
        FOS_CONSOLE_CHANNEL_UART,
#endif
#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
        FOS_CONSOLE_CHANNEL_USB_SERIAL_JTAG,
#endif
#if FOS_CONSOLE_HAS_USB_CDC
        FOS_CONSOLE_CHANNEL_USB_CDC,
#endif
    };
    /* Zeroed (.bss), the channel set here: an initialised one is a kilobyte
     * of line buffers stored in the image. */
    static console_line_state_t states[sizeof(channels) / sizeof(channels[0])];
    const size_t count = sizeof(states) / sizeof(states[0]);
    for (size_t i = 0; i < count; i++) states[i].channel = channels[i];

    console_prompt();
    while (true) {
        for (size_t i = 0; i < count; i++) {
            /* One byte at a time: whatever follows a command's newline may be
             * a raw usb_api payload, which has to stay in the driver's buffer
             * for usb_api_read_exact. The blocking read is what paces the
             * loop (no vTaskDelay: at CONFIG_FREERTOS_HZ=100 anything under
             * 10ms rounds to 0 ticks and starves IDLE0); a channel with bytes
             * queued is drained before the other channel gets its turn, so a
             * busy port never waits one timeout per byte. */
            uint8_t ch;
#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
            /* No driver behind it until a host is seen, and never on a board
             * whose USB pads are spoken for. */
            if (states[i].channel == FOS_CONSOLE_CHANNEL_USB_SERIAL_JTAG) {
                console_poll_usb_serial_jtag();
                if (!s_usj_attach.installed) continue;
            }
#endif
            int n = console_channel_read(states[i].channel, &ch, 1, pdMS_TO_TICKS(10));
            while (n > 0) {
                console_feed_byte(&states[i], ch);
                n = console_channel_read(states[i].channel, &ch, 1, 0);
            }
        }
    }
}

#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
static esp_err_t console_init_usb_serial_jtag(void)
{
    /* Commands are LF-delimited; raw usb_api payload bytes must not be CRLF-normalized. */
    usb_serial_jtag_vfs_set_rx_line_endings(ESP_LINE_ENDINGS_LF);
    usb_serial_jtag_vfs_set_tx_line_endings(ESP_LINE_ENDINGS_CRLF);

    usb_serial_jtag_driver_config_t usb_serial_jtag_config = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
    usb_serial_jtag_config.rx_buffer_size = 8192;
    usb_serial_jtag_config.tx_buffer_size = 2048;
    esp_err_t err = usb_serial_jtag_driver_install(&usb_serial_jtag_config);
    if (err != ESP_OK) return err;
    /* Also covers the secondary-console writes: stdout's mirror to this port
     * goes through the same VFS, and with the driver installed it is
     * interrupt-driven instead of a polled FIFO. With no host attached (or
     * no USB pins wired, reTerminal E10xx) the VFS drops the bytes. */
    usb_serial_jtag_vfs_use_driver();
    return ESP_OK;
}
#endif

#if FOS_CONSOLE_HAS_UART
static esp_err_t console_init_uart(void)
{
    uart_vfs_dev_port_set_rx_line_endings(FOS_CONSOLE_UART_NUM, ESP_LINE_ENDINGS_LF);
    uart_vfs_dev_port_set_tx_line_endings(FOS_CONSOLE_UART_NUM, ESP_LINE_ENDINGS_CRLF);

    /* Same rate the ROM and the bootloader already use on this port, so a
     * terminal opened for the boot log keeps working into the prompt. The
     * crystal clock keeps the baud rate stable across APB frequency changes. */
    const uart_config_t uart_config = {
        .baud_rate = CONFIG_ESP_CONSOLE_UART_BAUDRATE,
        .data_bits = UART_DATA_8_BITS,
        .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_1,
        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
#if SOC_UART_SUPPORT_XTAL_CLK
        .source_clk = UART_SCLK_XTAL,
#else
        .source_clk = UART_SCLK_DEFAULT,
#endif
    };
    esp_err_t err = uart_param_config(FOS_CONSOLE_UART_NUM, &uart_config);
    if (err != ESP_OK) return err;
    /* Pins stay where the ROM routed them (U0TXD/U0RXD): that is where a
     * board's USB-UART bridge sits, or it could not have flashed the chip.
     * No flow control is possible on that bridge: RTS/CTS are not wired on
     * a CH340-only board and no host tool speaks XON/XOFF, so the 8 KB ring
     * is the whole buffer — payload reads run above the render task to keep
     * it drained (FOS_CONSOLE_PAYLOAD_PRIORITY). */
    err = uart_driver_install(FOS_CONSOLE_UART_NUM, 8192, 2048, 0, NULL, 0);
    if (err != ESP_OK) return err;
    /* The driver's default interrupts at 120 of the FIFO's 128 bytes: 0.7 ms
     * to overrun at 115200, and a frame writing PSRAM flat out holds the LCD's
     * refill interrupt, and so this one, for most of that (a scene push lost a
     * byte or two in 150 KB while Hellfire ran). 64 leaves 5.5 ms. */
    uart_set_rx_full_threshold(FOS_CONSOLE_UART_NUM, 64);
    /* Interrupt-driven stdout: a polled FIFO write would spin the CPU for the
     * whole of a base64 preview at 115200 baud. */
    uart_vfs_dev_use_driver(FOS_CONSOLE_UART_NUM);
    return ESP_OK;
}
#endif

esp_err_t fos_console_start(void)
{
    esp_err_t err = ESP_OK;
    fcntl(fileno(stdout), F_SETFL, 0);

#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
    /* No USB-Serial/JTAG channel on a board whose USB pads are spoken for
     * (an I2C bus, a touch controller or a microphone on GPIO19/20): the
     * driver would take the pads back from them. The UART channel is the
     * console there. */
    bool usb_pads_taken = fos_usb_pads_claimed();
    /* With the pads free, the driver waits for a USB host on the native port
     * (console_poll_usb_serial_jtag, from the console task): stdout's mirror
     * to it is the VFS's polled FIFO until then, which drops the bytes when
     * no host reads them, as on a board with the pads claimed. */
#endif
#if FOS_CONSOLE_HAS_UART
    err = console_init_uart();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "uart console init failed: %s", esp_err_to_name(err));
        return err;
    }
#endif
#if FOS_CONSOLE_HAS_USB_CDC
    /* Before the task: its channel reads from the device. A failure leaves
     * the UART (and USB-Serial/JTAG) console as it is. */
    err = fos_usb_cdc_start();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "usb cdc console init failed: %s", esp_err_to_name(err));
        err = ESP_OK;
    }
#endif
#if FOS_CONSOLE_HAS_USB_SERIAL_JTAG
    if (usb_pads_taken) {
        /* After the UART console is up: the notice is a whole line on the
         * wire. Printed before it, it raced the log ring's first flush and
         * came out cut short ("co" on the Sunton, 2026-11-22). */
        printf("console: the USB pads are spoken for here, no usb-serial-jtag channel\n");
        fflush(stdout);
    }
#endif

#if FOS_CONSOLE_HAS_USB_CDC
    /* It reads the USB port: on TinyUSB's core and below its task, payload
     * priority included (FOS_USB_CDC_CORE). */
    _Static_assert(FOS_CONSOLE_PAYLOAD_PRIORITY < FOS_USB_CDC_TASK_PRIORITY,
                   "the console must stay below TinyUSB's task while it reads a payload");
    BaseType_t core = FOS_USB_CDC_CORE;
#else
    BaseType_t core = tskNO_AFFINITY;
#endif
    if (xTaskCreatePinnedToCore(fos_console_task, "console", FOS_CONSOLE_TASK_STACK_SIZE, NULL,
                                FOS_CONSOLE_TASK_PRIORITY, NULL, core) != pdTRUE) {
        return ESP_FAIL;
    }
    return ESP_OK;
}
