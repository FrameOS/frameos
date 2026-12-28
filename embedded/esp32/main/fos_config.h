/*
 * FrameOS embedded config store.
 *
 * One NVS namespace ("frameos") holding everything a frame needs to run.
 * Compile-time defaults are the neutral fallbacks in fos_defaults.h; NVS
 * always wins, so a device provisioned in the field keeps its settings
 * across OTA. The TLS server certificate and key are stored as NVS blobs
 * (a PEM exceeds the NVS string limit); everything else is a string or a
 * scalar under a short key.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#if __has_include("sdkconfig.h")
#include "sdkconfig.h"
#endif

/* The highest GPIO a pin setting may name, before the chip's own table
 * (fos_config_gpio_pin_reserved) has its say: the S3's 48 (the C3 and the
 * classic ESP32 end lower, and their table refuses the rest), and the
 * ESP32-S31's 61. Held to 48 there, the ESP-Mosaico's bus (GPIO56), and so
 * its touch panel, and its BOOT key (GPIO61) were refused as they were read,
 * and the board took no taps (2026-12-03). The host tests build both. */
#ifndef FOS_GPIO_PIN_MAX
#if CONFIG_IDF_TARGET_ESP32S31
#define FOS_GPIO_PIN_MAX 61
#else
#define FOS_GPIO_PIN_MAX 48
#endif
#endif

#define FOS_STR_LEN 128
#define FOS_AP_PSK_LEN 64          /* WPA2 passphrases are 8-63 characters */
#define FOS_URL_LEN 256
#define FOS_TLS_PEM_LEN 4096
#define FOS_GPIO_BUTTONS_MAX 8
#define FOS_GPIO_BUTTON_LABEL_LEN 32
#define FOS_GPIO_BUTTONS_SPEC_LEN 384
/* `buzzer_tone_hz` bounds, the contract's rule: a passive piezo is audible
 * well inside them. */
#define FOS_BUZZER_TONE_HZ_MIN 100
#define FOS_BUZZER_TONE_HZ_MAX 10000
/* The USB disk panel's settings (usb_folder, usb_file, usb_replug, usb_inks)
 * handed to it again: the next picture follows them. */
void fos_usb_disk_config_changed(void);

/* `render_scale`'s ceiling, the contract's rule (0..4), in the thousandths
 * the config keeps it in. */
#define FOS_RENDER_SCALE_MILLI_MAX 4000
#define FOS_ASSETS_PATH_LEN 128
/* frame.json's `colors` block as compact JSON (docs/asset-color-profiles.md):
 * the automatic fit switch and the frame-wide correction. Big enough for
 * every slider spelled out; "" = the runtime's defaults. */
#define FOS_COLORS_LEN 640
/* frame.json's `palette`, colour list only, as compact JSON
 * (`["#rrggbb", …]`, at most 16 entries = 162 bytes); "" = the panel's
 * built-in palette. The names the cloud and backend store with it never
 * reach the device: nothing here reads them. */
#define FOS_PALETTE_LEN 192
/* frame.json's `eventMap` as compact JSON (docs/events.md, "Event map"): what
 * the frame's buttons do whatever scene shows, the rule list a control plane
 * writes (`[{event, match, as, emit}, …]`, ~110 bytes a rule; the esp32
 * profile takes eight). "" = none. The board preset's own map is the default
 * when NVS holds no key (fos_board_event_map). */
#define FOS_EVENT_MAP_LEN 1024

typedef enum {
    FOS_RENDER_LOCAL = 0,  /* render scenes on-device with the Nim runtime */
    FOS_RENDER_REMOTE = 1, /* thin client: fetch prerendered bitmap from backend */
} fos_render_mode_t;

/* How a USB disk board's pictures reach its display (picture_via; the
 * contract's enum, in its order). */
#define FOS_PICTURE_VIA_USB 0
#define FOS_PICTURE_VIA_NETWORK 1

typedef struct {
    int8_t rst;
    int8_t dc;
    int8_t cs;
    int8_t cs2; /* second CS for dual-controller panels, -1 = not wired */
    int8_t busy;
    int8_t sck;
    int8_t mosi;
    int8_t pwr; /* -1 = not wired */
} fos_pins_t;

/* The PDM microphone (docs/voice-chat.md): clock out, data in, and the GPIO
 * that powers it (-1 = always on). clk or data -1 = no microphone. */
typedef struct {
    int8_t clk;
    int8_t data;
    int8_t pwr;
} fos_mic_pins_t;

typedef struct {
    int8_t pin; /* a GPIO; in fos_buttons.c's own list also FOS_BUTTON_EXPANDER_PIN(n) */
    char label[FOS_GPIO_BUTTON_LABEL_LEN];
} fos_gpio_button_t;
/* A key on the board's I2C IO expander's pin `n`, not a GPIO: the Waveshare
 * ESP32-S3-Touch-AMOLED-1.75's PWR key is its TCA9554's P4
 * (fos_board_expander_keys). The board's, like its touch pins: no setting
 * names it, the button task adds it to the configured keys, reads it by its
 * poll, and it can wake nothing. */
#define FOS_BUTTON_EXPANDER_BASE 64
#define FOS_BUTTON_EXPANDER_PIN(n) (FOS_BUTTON_EXPANDER_BASE + (n))
#define FOS_BUTTON_IS_EXPANDER(pin) ((pin) >= FOS_BUTTON_EXPANDER_BASE && (pin) < FOS_BUTTON_EXPANDER_BASE + 8)
/* A key the touch controller reports, not a GPIO: the XTEINK X4 Pro's
 * capacitive Home pad below the glass, the GT911's key bit
 * (fos_board_extras, fos_touch_key_down). Read by the button task's poll
 * like an expander key, and it wakes nothing on its own. */
#define FOS_BUTTON_TOUCH_KEY (FOS_BUTTON_EXPANDER_BASE + 8)

/* The capacitive touch panel (fos_touch.c; docs/events.md "Input"): a GT911
 * on its I2C bus, its interrupt line, its reset and the load switch that
 * powers it (-1 = always on). sda or scl -1 = no touch panel. The Seeed
 * reTerminal Sticky: sda 3, scl 2, int 21, rst 41, en 42; the E1003: sda 19,
 * scl 20 (the clock's bus, shared), int 2, rst 48. */
typedef struct {
    int8_t sda;
    int8_t scl;
    int8_t irq;
    int8_t rst;
    int8_t en;
} fos_touch_pins_t;

/* An I2S audio codec (fos_codec.c): the Waveshare PhotoPainter and 13.3E6
 * carry an ES8311 DAC (the speaker, behind a power amplifier on `pa`) and an
 * ES7210 ADC (the microphones) on one I2S bus; the chips themselves sit on
 * one of `i2c_buses`. `din` is data INTO the chip (the ADC's out), `dout`
 * data out of it (the DAC's in). bclk or ws -1 = no codec. */
typedef struct {
    int8_t mclk;
    int8_t bclk;
    int8_t ws;
    int8_t din;
    int8_t dout;
    int8_t pa;
} fos_codec_pins_t;

typedef struct {
    bool enabled;
    /* Format a card at boot when — and only when — the probe in fos_sd_probe.c
     * can prove it holds nothing (no filesystem at all, or an exFAT volume with
     * an empty root directory). Anything it cannot prove empty is left
     * untouched. On by default so a brand-new card just works; turn it off with
     * `set assets_sd_autoformat 0` to require the explicit `sd format`. */
    bool autoformat;
    int8_t cs;
    int8_t sck;
    int8_t miso;
    int8_t mosi;
    /* The slot's power switch (driven high before the mount; the Seeed
     * reTerminal E-series gates its TF socket through a TPS22916 on GPIO16)
     * and its card-detect contact (low = a card is seated, GPIO15 there);
     * -1 = not wired. When sck/mosi are the panel's, the card shares the
     * display's SPI bus (fos_assets_sd.c). */
    int8_t pwr;
    int8_t det;
    uint32_t max_freq_khz;
} fos_assets_sd_config_t;

/* The board's status LED (fos_led.c): one GPIO, lit high or low, or one
 * WS2812-class addressable pixel. It follows the buzzer: lit while a note
 * sounds, so a board without a buzzer (or with it silenced) still shows the
 * press, the hold and the voice chat's cues. */
typedef enum {
    FOS_LED_GPIO = 0,          /* lit when the pin is high */
    FOS_LED_GPIO_INVERTED = 1, /* lit when the pin is low (reTerminal E-series) */
    FOS_LED_WS2812 = 2,        /* one addressable RGB pixel, data on the pin */
} fos_led_type_t;

/* The chip's clock (the contract's `cpu_mode`, main.c applies it at boot):
 * 160 MHz saves battery, 240 MHz renders about a third faster. */
typedef enum {
    FOS_CPU_AUTO = 0,        /* 240 on an RGB LCD or a touch panel, else 160 */
    FOS_CPU_BATTERY = 1,     /* 160 MHz */
    FOS_CPU_PERFORMANCE = 2, /* 240 MHz */
} fos_cpu_mode_t;

/* The board's I2C peripheral buses (fos_i2c.c): the firmware probes each for
 * the chips it knows (a PCF8563 clock, a SHT4x climate sensor, a SY6974B
 * charger) and uses what answers. The reTerminal E1001/E1002 carry two
 * (19/20 with the clock and the sensor, 39/40 with the charger), the E1004
 * one (19/20, all three). */
#define FOS_I2C_BUSES_MAX 2
typedef struct {
    int8_t sda;
    int8_t scl;
} fos_i2c_bus_t;

typedef struct {
    char wifi_ssid[FOS_STR_LEN];
    char wifi_pass[FOS_STR_LEN];
    char backend_url[FOS_URL_LEN]; /* e.g. http://192.168.1.10:8989 */
    char api_key[FOS_STR_LEN];     /* frame server_api_key */
    /* Cloud-managed frames (docs/cloud-frames.md): provider base URL and the
     * single-use enrollment claim token. The claim token lives in NVS only
     * until enrollment succeeds or permanently fails, then it is erased.
     * Long-lived cloud credentials (Ed25519 seed, access token) are NVS-only
     * and managed by fos_cloud.c — they never enter this struct. */
    char cloud_url[FOS_URL_LEN];   /* e.g. https://cloud.frameos.net */
    char claim_token[FOS_STR_LEN]; /* FRCT_…, single use, short lived */
    uint32_t frame_id;
    char hostname[FOS_STR_LEN];    /* DHCP hostname, e.g. "kitchen" */
    char hardware_preset[FOS_STR_LEN]; /* e.g. waveshare_esp32_s3_photopainter */
    char panel[FOS_STR_LEN];       /* e.g. EPD_7in5_V2, or "none" */
    char time_zone[FOS_STR_LEN];   /* IANA name, e.g. Europe/Brussels; "" = UTC (fos_tz.h) */
    fos_render_mode_t render_mode;
    uint16_t rotate;               /* 0/90/180/270 — scenes render rotated, packers map to panel */
    char scaling_mode[16];         /* contain/cover/stretch/center — the FALLBACK
                                    * fit for image consumers that do not place
                                    * the image themselves (since #321 a node's
                                    * own placement wins); "cover" by default */
    uint16_t render_scale_milli;   /* frame.json `renderScale` (the contract's
                                    * `render_scale`) in thousandths, 1500 =
                                    * 1.5: JSX from .tsx/.jsx apps is laid out
                                    * for a panel this many times smaller and
                                    * drawn sharp at full size. 0 = automatic
                                    * (the Nim runtime's, from the panel size),
                                    * at most FOS_RENDER_SCALE_MILLI_MAX. NVS
                                    * `render_scale_m` (u16), absent = 0; pushed
                                    * into the Nim runtime every pass like
                                    * scaling_mode, so it applies live */
    char colors[FOS_COLORS_LEN];   /* `{"autoFit":"off","global":{...}}`, "" = defaults;
                                    * pushed into the Nim runtime every pass like
                                    * scaling_mode, so it applies live */
    char palette[FOS_PALETTE_LEN]; /* `["#rrggbb", …]` the panel dithers to, "" = the
                                    * driver's own table; pushed every pass like colors,
                                    * so it applies on the next render */
    char event_map[FOS_EVENT_MAP_LEN]; /* the frame's event map, compact JSON, "" = none;
                                        * pushed every pass like colors, applies to the
                                        * next press (fos_nim_set_event_map_impl) */
    uint32_t max_http_response_bytes;
    uint32_t http_spill_force_bytes; /* debug: HTTP bodies over this many buffered
                                      * bytes spill to storage even with PSRAM
                                      * free (0 = off, spill on pressure only) */
    bool debug_logging;            /* debug: a memory profile of each render
                                    * (the picture's bytes, the heap delta) */
    bool server_send_logs;         /* upload runtime/render logs to backend */
    /* Escape hatch for the cloud-managed private-network deny
     * (components/frameos_nim/include/fos_netguard.h), matching
     * `network.allowLocalNetworkAccess` in the native build's frame.json: 1
     * lets scenes on an enrolled frame keep talking to the LAN.
     *
     * Local-only on purpose. It is reachable from the USB console, and from
     * the cloud's `lan_access_set` only with the code the frame shows on its
     * panel (fos_lan_access.h) — not in the cloud `set_settings` allowlist,
     * not in the backend settings poll, not in the local HTTP API — because a
     * provider that could flip its own leash would not have one. */
    bool allow_local_network;
    /* frame.json `frameSettingsOnScreen` (the contract's
     * `frame_settings_on_screen`): the settings on the frame's own screen
     * offer the frame page behind the gear (docs/scene-settings.md "The frame
     * page"). NVS `fs_on_screen` (u8), absent = on. Set by the backend
     * settings poll, the cloud set_settings and the console. */
    bool frame_settings_on_screen;
    /* The device's own override of the above: on, the frame page is offered
     * whatever the control plane says, so a frame whose Wi-Fi broke behind a
     * locked page is not locked out (a Pi's is a file on its boot partition).
     * NVS `settings_unlock` (u8), absent = off; the USB console alone sets
     * it, no plane does. */
    bool settings_unlock;
    bool tls_enable;               /* serve the frame HTTP API over HTTPS too */
    uint16_t tls_port;             /* HTTPS port, default mirrors Pi Caddy proxy */
    char tls_server_cert[FOS_TLS_PEM_LEN];
    char tls_server_key[FOS_TLS_PEM_LEN];
    bool admin_auth_enabled;       /* protect setup/control routes outside hotspot mode */
    char admin_user[FOS_STR_LEN];
    char admin_pass[FOS_STR_LEN];
    /* WPA2 passphrase of the provisioning AP (FrameOS-XXXX). Minted from
     * hardware entropy the first time the portal starts and kept in NVS, so
     * a fresh device is not provisioned by whoever is nearest; shown on the
     * status screen and over the console (`config`), settable with
     * `set ap_psk`. */
    char ap_psk[FOS_AP_PSK_LEN];
    char assets_path[FOS_ASSETS_PATH_LEN]; /* VFS mount point for local assets, default /srv/assets */
    fos_assets_sd_config_t assets_sd;
    bool deep_sleep;               /* deep sleep between refreshes */
    bool deep_sleep_on_battery;    /* deep sleep between refreshes, but only while running on battery */
    bool wake_schedule;            /* align deep-sleep wake to wall-clock interval boundaries */
    uint32_t wake_check_sec;       /* while deep sleeping, wake at least this often to check the
                                    * control plane for commands (0 = only wake to render) */
    uint32_t awake_after_input_sec; /* a press or a tap keeps a deep-sleeping frame up this long,
                                     * so the next one finds it awake (0 = sleep as soon as it can) */
    bool sleep_mark;               /* the moon over the picture while deep
                                    * asleep (fos_client.c draw_sleep_mark).
                                    * Default on. */
    int8_t battery_pin;            /* ADC1 GPIO for battery voltage, -1 = none */
    float battery_divider;         /* Vbat = Vpin * divider (default 2.0) */
    int8_t battery_enable_pin;     /* GPIO driven high to enable the battery
                                    * divider (Seeed reTerminal E10xx: GPIO21),
                                    * -1 = always-on divider */
    int8_t buzzer_pin;             /* passive buzzer, PWM-driven (Seeed reTerminal
                                    * E-series: GPIO45): sounds while a registered
                                    * button press is held. -1 = none / silent */
    uint16_t buzzer_tone_hz;       /* pitch of that tone (default 2000); a refused
                                    * press buzzes a quarter of it */
    int8_t led_pin;                /* the board's status LED, -1 = none (fos_led.c) */
    uint8_t led_type;              /* fos_led_type_t */
    fos_i2c_bus_t i2c_buses[FOS_I2C_BUSES_MAX]; /* peripheral I2C buses, probed at boot (fos_i2c.c) */
    uint8_t i2c_bus_count;
    fos_mic_pins_t mic_pins;       /* the PDM microphone (Seeed reTerminal
                                    * E1001/E1002: clk 42, data 41, pwr 38);
                                    * clk/data -1 = none */
    fos_touch_pins_t touch_pins;   /* the touch panel (reTerminal Sticky: a GT911
                                    * on sda 3 / scl 2, int 21, rst 41, en 42);
                                    * sda/scl -1 = none */
    fos_codec_pins_t codec_pins;   /* the I2S audio codec (Waveshare PhotoPainter,
                                    * 13.3E6): the speaker and the microphones;
                                    * bclk/ws -1 = none */
    bool voice_chat;               /* holding the key the event map binds to
                                    * voiceChat (REFRESH on the E1001/E1002)
                                    * talks to the AI chat (docs/voice-chat.md);
                                    * off keeps the microphone shut whatever
                                    * the map says. Default on. */
    bool auto_rotate;              /* the picture turns to stand upright as the
                                    * frame is turned, by its accelerometer
                                    * (fos_rotation.c, docs/accelerometer.md).
                                    * Live; default off. */
    char imu_axes[16];             /* the accelerometer's axes on the panel,
                                    * "x=-y,y=x,z=z" (fos_motion_parse_axes);
                                    * "" = the board's (fos_imu.c). */
    /* The USB disk panel (USB_DISK, usb_disk_panel.h): where its picture goes
     * on the stick and how it is put in. Live; the size takes a restart. */
    char usb_folder[64];           /* "" = the root (a Samsung EMDX reads
                                    * SAMSUNG_E-Paper) */
    char usb_file[64];             /* the file's name without its extension,
                                    * "{n}" the picture's number */
    uint16_t usb_replug_ms;        /* unplugged this long between pictures;
                                    * 0 = a medium change instead */
    uint16_t usb_width, usb_height; /* the picture's size, the display's
                                    * own shape (a frame hung the other way
                                    * turns its canvas into it); 0 =
                                    * 1920x1080 */
    uint8_t usb_inks;              /* FOS_USB_INKS_*: the display's inks,
                                    * which a render is dithered to. Live. */
    uint8_t picture_via;           /* FOS_PICTURE_VIA_*: the USB disk's
                                    * pictures on the stick or over the
                                    * network to the EMDX (fos_emdx.h).
                                    * Takes a restart. */
    /* A Samsung EMDX on the network (fos_emdx.h): read for its battery and
     * set to emdx_standby, and the pictures' way with picture_via network.
     * Live. */
    char emdx_host[64];            /* its address or name, "" none */
    char emdx_pin[17];             /* its PIN, never logged */
    uint8_t emdx_standby;          /* FOS_MDC_STANDBY_*: keep, off, on */
    bool touch_beep;               /* e-paper: a click when something takes a
                                    * press on the glass, and when it lifts.
                                    * Default on. */
    uint8_t click_sounds;          /* FOS_CLICK_SOUNDS_*: what the buzzer (and
                                    * the LED) make of a tap or a key, on top
                                    * of touch_beep. The frame's own (its frame
                                    * page, the console): no plane sets it.
                                    * Default normal. */
    uint8_t volume;                /* the frame's volume in percent, applied
                                    * to every sound (fos_volume.h, docs/audio.md):
                                    * the buzzer's duty, the codec's tone ring.
                                    * Default 100, as loud as before. Live. */
    bool muted;                    /* nothing sounds (the LED still follows the
                                    * notes); `volume` is kept. Live. */
    bool microphone_off;           /* nothing hears: no voice chat, no recording
                                    * (docs/audio.md "Inputs"). Live. */
    int8_t input_gain;             /* dB added to what the microphone hears,
                                    * -12..24, after the board's own. Live. */
    bool bluetooth;               /* Bluetooth LE keyboards and mice
                                    * (fos_bt.c), read at boot. Default off. */
    uint8_t cpu_mode;              /* fos_cpu_mode_t, read at boot */
    uint8_t epaper_waveform;       /* the experimental e-paper waveform, an
                                    * EPD_WAVEFORM_* code (the contract's
                                    * `epaper_waveform`, docs/epaper-waveforms.md;
                                    * NVS `epd_waveform`): handed to the panel
                                    * driver at the display's init, so a change
                                    * reboots. A panel that does not offer it
                                    * runs its own. EPD_WAVEFORM_UNSET until
                                    * somebody chooses: the panel's default,
                                    * known once the display is up (main.c). */
    char epaper_waveform_options[129]; /* that waveform's options as the frame
                                    * keeps them, `name=value` pairs (the
                                    * contract's `epaper_waveform_options`,
                                    * NVS `epd_wave_opt`): "" its own values.
                                    * Read with the waveform, so a change
                                    * reboots. */
    /* The glass's brightness in percent where the display can set it
     * (fos_display_brightness: the AMOLED's register, a backlight's PWM):
     * `brightness` (5..100, default 100), and after `dim_after_sec` without
     * input (0 = never) `dim_brightness` (0..100, default 10) until the next
     * touch or press (fos_client.c). Live, from both planes and the console. */
    uint8_t brightness;
    uint8_t dim_brightness;
    uint32_t dim_after_sec;
    /* While dimmed, the frame draws at the clock's whole `dim_render_sec`
     * (60: on the minute) and no more often, where it runs its scene itself
     * (fos_power_dim_paced_ms). 0 = as the scene asks (the default). */
    uint32_t dim_render_sec;
    /* Partial refreshes the 7.5" B (GDEW075Z08) makes before the next changed
     * picture is a full refresh; 0 = the panel's default
     * (`partial_max_refreshes_before_full`, frameos_display.c). Live. */
    uint16_t partial_max_refreshes;
    /* A frontlit e-paper's lamp (fos_frontlight.c): its level in percent,
     * 0 = off (the default), the last one that was on (what `toggleLight`
     * goes back to; default 50), and its warmth (0 cool .. 100 warm, default
     * 50). The frame's own (its frame page, its keys, the console): no plane
     * sets it. */
    uint8_t frontlight;
    uint8_t frontlight_last;
    uint8_t frontlight_warmth;
    size_t gpio_button_count;
    fos_gpio_button_t gpio_buttons[FOS_GPIO_BUTTONS_MAX];
    fos_pins_t pins;
} fos_config_t;

esp_err_t fos_config_init(void);
/* The live config; mutate + fos_config_save() to persist. */
fos_config_t *fos_config(void);
esp_err_t fos_config_save(void);
/* NVS occupancy (32-byte entries) for the `status` line: a partition near
 * full is why a setting "took" on the console and was gone after a reboot. */
esp_err_t fos_config_nvs_stats(size_t *used_entries, size_t *free_entries, size_t *total_entries);
esp_err_t fos_config_erase(void);
bool fos_config_wifi_ready(void);
/* Is the frame page of the settings on the screen offered: the control
 * plane's `frame_settings_on_screen`, or the console's `settings_unlock`. */
bool fos_config_frame_page_offered(void);
/* Normalize a rotation onto the four the renderer supports. Any equivalent
 * angle is accepted (mod 360, negatives included); anything that is not a
 * right angle is refused. Every writer of `rotate` — the USB console, the
 * backend settings poll and the cloud set_settings verb — goes through this
 * so they cannot drift apart. */
bool fos_config_normalize_rotate(double value, uint16_t *out);
/* Normalize a scaling mode onto the four the renderer supports
 * (contain/cover/stretch/center, case-insensitive). Same contract as
 * normalize_rotate: every writer — USB console, backend settings poll,
 * cloud set_settings — goes through this so they cannot drift apart. */
bool fos_config_normalize_scaling_mode(const char *value, char *out, size_t out_len);
/* Normalize a render scale (0 = automatic, else up to 4, fractions allowed)
 * onto the thousandths `render_scale_milli` keeps, rounded to the nearest.
 * NaN, infinities, negatives and anything over 4 are refused with `out`
 * untouched. Same contract as normalize_rotate: every writer — USB console,
 * backend settings poll, cloud set_settings — goes through this. */
bool fos_config_normalize_render_scale(double value, uint16_t *out_milli);
/* Tap and click sounds (the frame page's select of that name,
 * docs/scene-settings.md): silent, normal, and room for more modes after
 * these (a new one is a number here and an option in the page's list). */
#define FOS_CLICK_SOUNDS_SILENT 0
#define FOS_CLICK_SOUNDS_NORMAL 1
#define FOS_CLICK_SOUNDS_LAST FOS_CLICK_SOUNDS_NORMAL
/* On every wire a mode is its name ("silent", "normal"): the planes' settings
 * (`clickSounds` from a backend, `click_sounds` from the cloud), the hardware
 * report and the frame page. The console also takes its number. Strict:
 * anything else is refused with `out` untouched. */
bool fos_config_parse_click_sounds(const char *text, uint8_t *out);
const char *fos_config_click_sounds_name(uint8_t mode);
/* Whether a press is heard (and seen on the LED) in `mode`. The one gate:
 * the click family and the loading chirp in fos_buzzer.c. */
static inline bool fos_click_sounds_audible(uint8_t mode)
{
    return mode != FOS_CLICK_SOUNDS_SILENT;
}
/* The console's spelling of the same: the whole of `text` is one number
 * ("1.5", "2", "0"); anything else, trailing junk included, is refused. */
bool fos_config_parse_render_scale(const char *text, uint16_t *out_milli);
/* "rst=5,dc=4,cs=3,cs2=-1,busy=6,sck=7,mosi=9,pwr=-1" (any subset) */
esp_err_t fos_config_parse_pins(const char *spec, fos_pins_t *pins);
void fos_config_format_pins(const fos_pins_t *pins, char *out, size_t out_len);
/* "cs=38,sck=39,miso=40,mosi=41" (any subset) */
esp_err_t fos_config_parse_assets_sd_pins(const char *spec, fos_assets_sd_config_t *assets_sd);
void fos_config_format_assets_sd_pins(const fos_assets_sd_config_t *assets_sd, char *out, size_t out_len);
/* "clk=42,data=41,pwr=38" (any subset; pwr -1 = always powered) */
esp_err_t fos_config_parse_mic_pins(const char *spec, fos_mic_pins_t *mic_pins);
void fos_config_format_mic_pins(const fos_mic_pins_t *mic_pins, char *out, size_t out_len);
/* "sda=3,scl=2,int=21,rst=41,en=42" (any subset; rst / en -1 = not wired) */
esp_err_t fos_config_parse_touch_pins(const char *spec, fos_touch_pins_t *touch_pins);
void fos_config_format_touch_pins(const fos_touch_pins_t *touch_pins, char *out, size_t out_len);
/* "mclk=14,bclk=15,ws=16,din=18,dout=17,pa=7" (any subset; mclk / pa -1 = not wired) */
esp_err_t fos_config_parse_codec_pins(const char *spec, fos_codec_pins_t *codec_pins);
void fos_config_format_codec_pins(const fos_codec_pins_t *codec_pins, char *out, size_t out_len);
/* `sda=19,scl=20;sda=39,scl=40`: up to FOS_I2C_BUSES_MAX buses, `;`-separated,
 * each with both pins; "" = none. Replaces the list. */
esp_err_t fos_config_parse_i2c_buses(const char *spec, fos_i2c_bus_t *buses, uint8_t *count);
void fos_config_format_i2c_buses(const fos_i2c_bus_t *buses, uint8_t count, char *out, size_t out_len);
/* The names of `led_type` and `cpu_mode` (the contract's enums; parsed by
 * the settings table, fos_settings_table.h). */
const char *fos_config_led_type_name(uint8_t type);
const char *fos_config_cpu_mode_name(uint8_t mode);
/* The contract's `epaper_waveform` ids (`stock`, `fastwave`,
 * `spectra6-fast`: fos_epaper_waveforms_gen.h, from docs/epaper-waveforms.json)
 * to their EPD_WAVEFORM_* code and back; an unknown name is false, an
 * unknown code `stock`. */
bool fos_config_parse_epaper_waveform(const char *name, uint8_t *code);
const char *fos_config_epaper_waveform_name(uint8_t code);
/* The clock `mode` runs the chip at, in MHz: auto picks 240 for a board
 * whose screen is watched (an RGB LCD, a touch panel) and 160 otherwise. */
int fos_config_cpu_mhz(uint8_t mode, bool lcd, bool touch);
/* The clock the chip waits at with nothing to run (fos_cpu.h): 80 MHz, the
 * least Wi-Fi works at. Performance keeps its 240, and an RGB LCD, which is
 * never idle, the clock it runs at. */
int fos_config_idle_mhz(uint8_t mode, bool rgb_lcd);
/* The clock a render runs at: auto renders at 240 even where it waits at 160. */
int fos_config_render_mhz(uint8_t mode, bool lcd, bool touch);
/* Pins the firmware refuses to hand to a button, the battery ADC read or the
 * divider's enable switch: outside the chip's GPIO range, an SPI flash /
 * PSRAM pad (an input pull-up or an output level on one of those wedges the
 * next boot, which a cloud `set_settings` push could otherwise cause), or a
 * pin a driver already claimed through esp_gpio_reserve. Returns NULL when
 * the pin is usable, else a short reason for the log line. -1 ("none") is
 * the caller's business, not this function's. */
const char *fos_config_gpio_pin_reserved(int pin);
/* "5:A\n6:B" — refuses a reserved pin (see above) as ESP_ERR_INVALID_ARG,
 * leaving `config` untouched. */
esp_err_t fos_config_parse_gpio_buttons(const char *spec, fos_config_t *config);
void fos_config_format_gpio_buttons(const fos_config_t *config, char *out, size_t out_len);
