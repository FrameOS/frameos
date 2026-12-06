/* EMDX stick: an ESP32-S3 that is a USB stick for a Samsung EMDX e-paper
 * display, and says everything the display does with it.
 *
 * The log goes to a ring in RAM, a file on flash (it outlives a power cut),
 * UDP lines to C.loghost:5514, the USB console when there is one, and
 * GET /log. Commands come from GET /cmd?c=..., the console, or the page at
 * the stick's address. Without Wi-Fi it opens the network EMDX-stick-XXXX
 * with a page at http://192.168.4.1 to set one. */

#include <ctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "esp_attr.h"
#include "esp_core_dump.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_ota_ops.h"
#include "esp_private/usb_phy.h"
#include "esp_rom_sys.h"
#include "esp_spiffs.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "hal/usb_serial_jtag_ll.h"
#include "soc/rtc_cntl_reg.h"
#include "tusb.h"

#include "stick.h"

#define FIRMWARE "emdx-stick 1 (" __DATE__ " " __TIME__ ")"
#define LOG_LINES 1024
#define LOG_LEN 200
#define UDP_PORT 5514
#define TZ_RULE "CET-1CEST,M3.5.0,M10.5.0/3"

stick_cfg_t C;
uint32_t g_boot, g_plugs;

static char (*s_lines)[LOG_LEN];
/* The last log line, in memory a restart keeps: what the board was doing when it went. */
RTC_NOINIT_ATTR static char s_last[LOG_LEN];
RTC_NOINIT_ATTR static uint32_t s_last_magic;
#define LAST_MAGIC 0x5EED1E57u
static volatile uint32_t s_seq;
static SemaphoreHandle_t s_log_lock;
static nvs_handle_t s_nvs;
static volatile bool s_ip_ok, s_ap_on, s_have_ssid;
static bool s_ever_joined;
static char s_ip[20];
static esp_netif_t *s_sta;
static uint8_t s_mac[6];
static volatile int32_t s_replug_req = -1;
static volatile bool s_download_req;
static int64_t s_last_plug_us;

/* ------------------------------------------------------------ time and the log */

int64_t now_us(void) { return esp_timer_get_time(); }

bool clock_valid(void) { return time(NULL) > 1735689600; /* 2025 */ }

void local_hms(char *out, size_t n)
{
    if (!clock_valid()) {
        snprintf(out, n, "NO CLOCK");
        return;
    }
    time_t t = time(NULL);
    struct tm tm;
    localtime_r(&t, &tm);
    strftime(out, n, "%H:%M:%S", &tm);
}

void lg(const char *fmt, ...)
{
    char msg[LOG_LEN - 40];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    char ts[24];
    if (clock_valid()) {
        struct timeval tv;
        gettimeofday(&tv, NULL);
        struct tm tm;
        localtime_r(&tv.tv_sec, &tm);
        snprintf(ts, sizeof ts, "%02d:%02d:%02d.%03d", tm.tm_hour, tm.tm_min, tm.tm_sec, (int)(tv.tv_usec / 1000));
    } else {
        long long ms = now_us() / 1000;
        snprintf(ts, sizeof ts, "+%lld.%03llds", ms / 1000, ms % 1000);
    }
    if (!s_lines) {
        printf("%s %s\n", ts, msg);
        return;
    }
    xSemaphoreTake(s_log_lock, portMAX_DELAY);
    char *slot = s_lines[s_seq % LOG_LINES];
    snprintf(slot, LOG_LEN, "%s b%u %s", ts, (unsigned)g_boot, msg);
    memcpy(s_last, slot, LOG_LEN);
    s_last_magic = LAST_MAGIC;
    s_seq++;
    xSemaphoreGive(s_log_lock);
    printf("%s b%u %s\n", ts, (unsigned)g_boot, msg);
}

static bool log_line(uint32_t seq, char *out, size_t n)
{
    bool ok = false;
    xSemaphoreTake(s_log_lock, portMAX_DELAY);
    if (seq < s_seq && s_seq - seq <= LOG_LINES) {
        snprintf(out, n, "%s", s_lines[seq % LOG_LINES]);
        ok = true;
    }
    xSemaphoreGive(s_log_lock);
    return ok;
}

static uint32_t oldest_seq(void) { return s_seq > LOG_LINES ? s_seq - LOG_LINES : 0; }

/* ------------------------------------------------------------ settings */

static uint32_t nvs_u32(const char *k, uint32_t d)
{
    uint32_t v;
    return nvs_get_u32(s_nvs, k, &v) == ESP_OK ? v : d;
}

static void cfg_load(void)
{
    C.w = nvs_u32("w", 2560);
    C.h = nvs_u32("h", 1440);
    C.bpp = nvs_u32("bpp", 8);
    C.writable = nvs_u32("writable", 1);
    C.cdc = nvs_u32("cdc", 1);
    C.ready_ms = nvs_u32("ready", 0);
    C.gap_ms = nvs_u32("gap", 1500);
    C.auto_min = nvs_u32("auto", 0);
    C.files = nvs_u32("files", FILES_BOTH);
    size_t n = sizeof C.loghost;
    if (nvs_get_str(s_nvs, "loghost", C.loghost, &n) != ESP_OK) C.loghost[0] = 0; /* `loghost <ip>` sets where the UDP lines go */
    g_boot = nvs_u32("boots", 0) + 1;
    g_plugs = nvs_u32("plugs", 0);
    nvs_set_u32(s_nvs, "boots", g_boot);
    nvs_commit(s_nvs);
}

void cfg_save(void)
{
    nvs_set_u32(s_nvs, "w", C.w);
    nvs_set_u32(s_nvs, "h", C.h);
    nvs_set_u32(s_nvs, "bpp", C.bpp);
    nvs_set_u32(s_nvs, "writable", C.writable);
    nvs_set_u32(s_nvs, "cdc", C.cdc);
    nvs_set_u32(s_nvs, "ready", C.ready_ms);
    nvs_set_u32(s_nvs, "gap", C.gap_ms);
    nvs_set_u32(s_nvs, "auto", C.auto_min);
    nvs_set_u32(s_nvs, "files", C.files);
    nvs_set_str(s_nvs, "loghost", C.loghost);
    nvs_commit(s_nvs);
}

void plugs_save(void)
{
    nvs_set_u32(s_nvs, "plugs", g_plugs);
    nvs_commit(s_nvs);
}

/* ------------------------------------------------------------ restarts */

static void restart_task(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(400));
    if (arg) {
        /* The ROM's download mode talks over the USB-Serial-JTAG: the chip's
         * one USB PHY goes back to it (a restart keeps the switch). */
        usb_serial_jtag_ll_phy_enable_external(false);
        REG_WRITE(RTC_CNTL_OPTION1_REG, RTC_CNTL_FORCE_DOWNLOAD_BOOT);
    }
    esp_restart();
}

static void restart_soon(bool download)
{
    lg(download ? "restarting into the download mode (esptool can flash it)" : "restarting");
    vTaskDelay(pdMS_TO_TICKS(300)); /* the log reaches the network */
    xTaskCreate(restart_task, "restart", 2048, download ? (void *)1 : NULL, 20, NULL);
}

/* ------------------------------------------------------------ commands */

typedef struct {
    char *b;
    size_t n, cap;
} out_t;

static void outf(out_t *o, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void outf(out_t *o, const char *fmt, ...)
{
    if (o->n >= o->cap) return;
    va_list ap;
    va_start(ap, fmt);
    int k = vsnprintf(o->b + o->n, o->cap - o->n, fmt, ap);
    va_end(ap);
    if (k > 0) o->n += (size_t)k < o->cap - o->n ? (size_t)k : o->cap - o->n - 1;
}

static void status_text(out_t *o)
{
    static char d[2048];
    char hms[16];
    disk_status(d, sizeof d);
    local_hms(hms, sizeof hms);
    outf(o, "%s\nboot %u, up %.0f s, clock %s, Wi-Fi %s%s\n", FIRMWARE, (unsigned)g_boot, now_us() / 1e6, hms,
         s_ip_ok ? s_ip : "not joined", s_ap_on ? " (its own network is open)" : "");
    outf(o, "USB: %s%s, %s\n", tud_mounted() ? "configured by a host" : "no host",
         tud_suspended() ? ", suspended" : "", C.cdc ? "disk + console" : "disk only");
    outf(o, "%s", d);
    static const char *FILES[] = {"the drawn picture", "the uploaded pictures", "the drawn and the uploaded pictures"};
    outf(o, "next plug-in: %s, drawn at %ux%u and %u bits; writable %u; disk comes in %u ms after plug-in; "
            "replug gap %u ms; auto replug every %u min; log to %s:%d\n",
         FILES[C.files % 3], (unsigned)C.w, (unsigned)C.h, (unsigned)C.bpp, (unsigned)C.writable,
         (unsigned)C.ready_ms, (unsigned)C.gap_ms, (unsigned)C.auto_min, C.loghost, UDP_PORT);
    pic_t P[PICS_MAX];
    int n = pics_list(P, PICS_MAX);
    outf(o, "uploaded pictures on flash: %d, %u KB free\n", n, (unsigned)(pics_room() / 1024));
    for (int i = 0; i < n; i++) outf(o, "  %s, %u bytes\n", P[i].name, (unsigned)P[i].len);
    outf(o, "PSRAM free %u, largest %u\n", (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
         (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM));
}

static const char HELP[] =
    "status | replug [ms] | eject | insert | auto <min> | files <drawn|uploads|both> | clear | rm <name>\n"
    "bpp <4|8|24> | size <w> <h> (the drawn picture)\n"
    "writable <0|1> | ready <ms> | gap <ms> | cdc <0|1> (next boot) | loghost <ip>\n"
    "wifi <ssid> <password> | download | restart\n";

static void run_cmd(const char *line, out_t *o)
{
    char cmd[24] = {0};
    sscanf(line, "%23s", cmd);
    const char *arg = line + strlen(cmd);
    while (*arg == ' ') arg++;
    if (strcmp(cmd, "wifi") == 0) lg("command: wifi (the network's name and password)");
    else if (strcmp(cmd, "status") != 0) lg("command: %s", line);

    unsigned a = 0, b = 0;
    int nums = sscanf(arg, "%u %u", &a, &b);
    if (!cmd[0] || strcmp(cmd, "help") == 0) {
        outf(o, "%s", HELP);
    } else if (strcmp(cmd, "status") == 0) {
        status_text(o);
    } else if (strcmp(cmd, "replug") == 0) {
        s_replug_req = nums >= 1 ? (int32_t)a : (int32_t)C.gap_ms;
        outf(o, "unplugging for %d ms, then a new stick\n", (int)s_replug_req);
    } else if (strcmp(cmd, "eject") == 0) {
        disk_eject();
        outf(o, "the disk is out\n");
    } else if (strcmp(cmd, "insert") == 0) {
        disk_insert();
        outf(o, "the disk is in\n");
    } else if (strcmp(cmd, "auto") == 0 && nums >= 1) {
        C.auto_min = a;
        cfg_save();
        if (a) outf(o, "replugging every %u min\n", a);
        else outf(o, "no automatic replug\n");
    } else if (strcmp(cmd, "files") == 0 && *arg) {
        if (strcmp(arg, "drawn") == 0) C.files = FILES_DRAWN;
        else if (strcmp(arg, "uploads") == 0) C.files = FILES_UPLOADS;
        else C.files = FILES_BOTH;
        cfg_save();
        outf(o, "files %s from the next plug-in\n", arg);
    } else if (strcmp(cmd, "clear") == 0) {
        outf(o, pics_clear() ? "the uploaded pictures are gone from the next plug-in\n" : "no pics partition\n");
    } else if (strcmp(cmd, "rm") == 0 && *arg) {
        outf(o, pics_remove(arg) ? "%s is gone from the next plug-in\n" : "no %s\n", arg);
    } else if (strcmp(cmd, "bpp") == 0 && nums >= 1 && (a == 4 || a == 8 || a == 24)) {
        C.bpp = a;
        cfg_save();
        outf(o, "%u-bit pictures from the next plug-in\n", a);
    } else if (strcmp(cmd, "size") == 0 && nums == 2 && a >= 64 && b >= 64 && a <= 4096 && b <= 4096) {
        C.w = a;
        C.h = b;
        cfg_save();
        outf(o, "%ux%u from the next plug-in\n", a, b);
    } else if (strcmp(cmd, "writable") == 0 && nums >= 1) {
        C.writable = a ? 1 : 0;
        cfg_save();
        outf(o, "writable %u\n", (unsigned)C.writable);
    } else if (strcmp(cmd, "ready") == 0 && nums >= 1) {
        C.ready_ms = a;
        cfg_save();
        outf(o, "the disk comes in %u ms after each plug-in\n", a);
    } else if (strcmp(cmd, "gap") == 0 && nums >= 1) {
        C.gap_ms = a;
        cfg_save();
        outf(o, "a replug stays unplugged %u ms\n", a);
    } else if (strcmp(cmd, "cdc") == 0 && nums >= 1) {
        C.cdc = a ? 1 : 0;
        cfg_save();
        outf(o, "%s from the next boot (restart)\n", C.cdc ? "disk + console" : "disk only");
    } else if (strcmp(cmd, "loghost") == 0 && *arg) {
        snprintf(C.loghost, sizeof C.loghost, "%s", arg);
        cfg_save();
        outf(o, "logging to %s:%d\n", C.loghost, UDP_PORT);
    } else if (strcmp(cmd, "wifi") == 0 && *arg) {
        char ssid[33] = {0};
        const char *sp = strchr(arg, ' ');
        size_t sl = sp ? (size_t)(sp - arg) : strlen(arg);
        if (sl > 32) sl = 32;
        memcpy(ssid, arg, sl);
        nvs_set_str(s_nvs, "ssid", ssid);
        nvs_set_str(s_nvs, "pass", sp ? sp + 1 : "");
        nvs_commit(s_nvs);
        outf(o, "joining %s after a restart\n", ssid);
        restart_soon(false);
    } else if (strcmp(cmd, "download") == 0) {
        s_download_req = true;
        outf(o, "into the download mode\n");
    } else if (strcmp(cmd, "restart") == 0) {
        outf(o, "restarting\n");
        restart_soon(false);
    } else {
        outf(o, "?\n%s", HELP);
    }
}

/* ------------------------------------------------------------ USB */

static tusb_desc_device_t s_dev = {
    .bLength = sizeof(tusb_desc_device_t),
    .bDescriptorType = TUSB_DESC_DEVICE,
    .bcdUSB = 0x0200,
    .bMaxPacketSize0 = CFG_TUD_ENDPOINT0_SIZE,
    .idVendor = 0x303A,
    .idProduct = 0x4054,
    .bcdDevice = 0x0100,
    .iManufacturer = 1,
    .iProduct = 2,
    .iSerialNumber = 3,
    .bNumConfigurations = 1,
};

static const uint8_t s_cfg_disk[] = {
    TUD_CONFIG_DESCRIPTOR(1, 1, 0, TUD_CONFIG_DESC_LEN + TUD_MSC_DESC_LEN, 0, 500),
    TUD_MSC_DESCRIPTOR(0, 5, 0x01, 0x81, 64),
};

static const uint8_t s_cfg_both[] = {
    TUD_CONFIG_DESCRIPTOR(1, 3, 0, TUD_CONFIG_DESC_LEN + TUD_MSC_DESC_LEN + TUD_CDC_DESC_LEN, 0, 500),
    TUD_MSC_DESCRIPTOR(0, 5, 0x01, 0x81, 64),
    TUD_CDC_DESCRIPTOR(1, 4, 0x82, 8, 0x03, 0x83, 64),
};

static char s_serial[16];
static const char *s_strings[] = {NULL, "FrameOS", "EMDX stick", s_serial, "EMDX stick console", "EMDX stick disk"};
static uint16_t s_str[34];

uint8_t const *tud_descriptor_device_cb(void) { return (uint8_t const *)&s_dev; }

uint8_t const *tud_descriptor_configuration_cb(uint8_t index)
{
    (void)index;
    return C.cdc ? s_cfg_both : s_cfg_disk;
}

uint16_t const *tud_descriptor_string_cb(uint8_t index, uint16_t langid)
{
    (void)langid;
    size_t n;
    if (index == 0) {
        s_str[1] = 0x0409;
        n = 1;
    } else {
        if (index >= sizeof s_strings / sizeof s_strings[0]) return NULL;
        const char *s = s_strings[index];
        n = strlen(s);
        if (n > 32) n = 32;
        for (size_t i = 0; i < n; i++) s_str[1 + i] = (uint8_t)s[i];
    }
    s_str[0] = (uint16_t)((TUSB_DESC_STRING << 8) | (2 * n + 2));
    return s_str;
}

void tud_mount_cb(void)
{
    disk_flush();
    lg("a host took the stick (USB configured), %.2f s after plug-in", (now_us() - s_last_plug_us) / 1e6);
}

void tud_umount_cb(void)
{
    disk_flush();
    lg("the host let go of the stick (USB unconfigured)");
}

void tud_suspend_cb(bool remote_wakeup_en)
{
    disk_flush();
    lg("the host suspended the USB bus%s", remote_wakeup_en ? " (wake-up by the stick allowed)" : "");
}

void tud_resume_cb(void)
{
    disk_flush();
    lg("the host woke the USB bus");
}

static uint32_t s_cdc_seq;
static bool s_cdc_was;
static char s_cmdline[200];
static size_t s_cmdlen;

static void cdc_write_all(const char *s, size_t n)
{
    int64_t until = now_us() + 500000;
    while (n && tud_cdc_connected() && now_us() < until) {
        uint32_t k = tud_cdc_write(s, (uint32_t)n);
        tud_cdc_write_flush();
        s += k;
        n -= k;
        if (!k) tud_task_ext(1, false);
    }
}

static void cdc_pump(void)
{
    if (!C.cdc) return;
    bool conn = tud_cdc_connected();
    if (conn && !s_cdc_was) s_cdc_seq = s_seq > 40 ? s_seq - 40 : 0;
    s_cdc_was = conn;
    if (!conn) return;
    while (tud_cdc_available()) {
        char c;
        if (tud_cdc_read(&c, 1) != 1) break;
        if (c == '\r' || c == '\n') {
            if (!s_cmdlen) continue;
            s_cmdline[s_cmdlen] = 0;
            s_cmdlen = 0;
            static char buf[2048];
            out_t o = {buf, 0, sizeof buf};
            run_cmd(s_cmdline, &o);
            for (char *p = buf; *p; p++) {
                if (*p == '\n') cdc_write_all("\r\n", 2);
                else cdc_write_all(p, 1);
            }
        } else if (s_cmdlen < sizeof s_cmdline - 1) {
            s_cmdline[s_cmdlen++] = c;
        }
    }
    if (s_cdc_seq < oldest_seq()) s_cdc_seq = oldest_seq();
    char line[LOG_LEN];
    while (s_cdc_seq < s_seq && tud_cdc_write_available() >= LOG_LEN + 2) {
        if (log_line(s_cdc_seq, line, sizeof line)) {
            tud_cdc_write_str(line);
            tud_cdc_write_str("\r\n");
        }
        s_cdc_seq++;
    }
    tud_cdc_write_flush();
}

static void usb_task(void *arg)
{
    (void)arg;
    usb_phy_handle_t phy;
    usb_phy_config_t pc = {
        .controller = USB_PHY_CTRL_OTG,
        .target = USB_PHY_TARGET_INT,
        .otg_mode = USB_OTG_MODE_DEVICE,
        .otg_speed = USB_PHY_SPEED_FULL,
    };
    ESP_ERROR_CHECK(usb_new_phy(&pc, &phy));
    if (!C.cdc) s_dev.idProduct = 0x4055;
    disk_new_volume();
    s_last_plug_us = now_us();
    tusb_init();
    lg("on the USB port as %s", C.cdc ? "a disk and a console" : "a disk");

    bool off = false;
    int64_t off_at = 0, gap = 0;
    for (;;) {
        tud_task_ext(5, false);
        disk_idle();
        int64_t t = now_us();
        if (!off && s_replug_req >= 0) {
            gap = s_replug_req;
            s_replug_req = -1;
            disk_flush();
            lg("unplugging in software for %u ms", (unsigned)gap);
            tud_disconnect();
            off = true;
            off_at = t;
        }
        if (off && t - off_at >= gap * 1000) {
            disk_new_volume();
            s_last_plug_us = now_us();
            tud_connect();
            off = false;
            lg("plugged in again");
        }
        if (!off && C.auto_min && s_replug_req < 0 && t - s_last_plug_us > (int64_t)C.auto_min * 60000000) {
            lg("%u minutes since the last plug-in: replugging", (unsigned)C.auto_min);
            s_replug_req = (int32_t)C.gap_ms;
        }
        if (s_download_req) {
            s_download_req = false;
            disk_flush();
            tud_disconnect();
            restart_soon(true);
        }
        cdc_pump();
    }
}

/* ------------------------------------------------------------ the log's way out */

static void log_task(void *arg)
{
    (void)arg;
    vTaskDelay(pdMS_TO_TICKS(20000));
    lg("mounting the log partition");
    esp_vfs_spiffs_conf_t sc = {.base_path = "/log", .partition_label = "log", .max_files = 3,
                                .format_if_mount_failed = true};
    bool fs = esp_vfs_spiffs_register(&sc) == ESP_OK;
    lg(fs ? "the log partition is mounted" : "the log partition does not mount: no log on flash");
    uint32_t file_seq = 0, udp_seq = 0;
    int sock = -1;
    int64_t last_file = 0;
    char line[LOG_LEN];
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(200));
        if (s_ip_ok && C.loghost[0]) {
            if (sock < 0) sock = socket(AF_INET, SOCK_DGRAM, 0);
            struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(UDP_PORT)};
            inet_aton(C.loghost, &to.sin_addr);
            if (udp_seq < oldest_seq()) udp_seq = oldest_seq();
            /* Paced, and a line the stack had no room for is sent again: a burst
             * at a join lost everything but the first line to the ARP queue. */
            for (int k = 0; sock >= 0 && udp_seq < s_seq && k < 20; k++) {
                if (log_line(udp_seq, line, sizeof line) &&
                    sendto(sock, line, strlen(line), 0, (struct sockaddr *)&to, sizeof to) < 0)
                    break;
                udp_seq++;
                vTaskDelay(pdMS_TO_TICKS(2));
            }
        }
        if (fs && file_seq < s_seq && now_us() - last_file > 2000000) {
            last_file = now_us();
            if (file_seq < oldest_seq()) file_seq = oldest_seq();
            FILE *f = fopen("/log/log.txt", "a");
            if (f) {
                while (file_seq < s_seq) {
                    if (log_line(file_seq, line, sizeof line)) fprintf(f, "%s\n", line);
                    file_seq++;
                }
                long size = ftell(f);
                fclose(f);
                if (size > 300000) {
                    unlink("/log/old.txt");
                    rename("/log/log.txt", "/log/old.txt");
                }
            }
        }
    }
}

/* ------------------------------------------------------------ Wi-Fi */

static void ap_start(void)
{
    if (s_ap_on) return;
    s_ap_on = true;
    wifi_config_t ac = {0};
    int n = snprintf((char *)ac.ap.ssid, sizeof ac.ap.ssid, "EMDX-stick-%02X%02X", s_mac[4], s_mac[5]);
    ac.ap.ssid_len = (uint8_t)n;
    ac.ap.channel = 6;
    ac.ap.authmode = WIFI_AUTH_OPEN;
    ac.ap.max_connection = 2;
    esp_wifi_set_mode(s_have_ssid ? WIFI_MODE_APSTA : WIFI_MODE_AP);
    esp_wifi_set_config(WIFI_IF_AP, &ac);
    lg("no Wi-Fi yet: join the open network %s and open http://192.168.4.1", (char *)ac.ap.ssid);
}

static void time_synced(struct timeval *tv)
{
    (void)tv;
    lg("the clock is set from the network (up %.1f s)", now_us() / 1e6);
}

static void wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    static int fails;
    static uint8_t last_reason;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START && s_have_ssid) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        wifi_event_sta_disconnected_t *d = data;
        if (s_ip_ok || d->reason != last_reason || fails % 20 == 0)
            lg("Wi-Fi: not connected (reason %u)", d->reason);
        last_reason = d->reason;
        fails++;
        s_ip_ok = false;
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_AP_STACONNECTED) {
        lg("a phone or computer joined the stick's own network");
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        snprintf(s_ip, sizeof s_ip, IPSTR, IP2STR(&e->ip_info.ip));
        s_ip_ok = true;
        s_ever_joined = true;
        fails = 0;
        lg("Wi-Fi: joined, http://%s (up %.1f s)", s_ip, now_us() / 1e6);
        static bool sntp;
        if (!sntp) {
            sntp = true;
            esp_sntp_config_t sc = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org");
            sc.sync_cb = time_synced;
            esp_netif_sntp_init(&sc);
        }
    }
}

static void net_task(void *arg)
{
    (void)arg;
    int64_t down_since = now_us();
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        if (s_ip_ok) {
            down_since = now_us();
            continue;
        }
        if (s_have_ssid && now_us() - down_since > 5000000) {
            down_since = now_us();
            esp_wifi_connect();
        }
        /* Its own network only for a board that never joined: on one radio it
         * makes rejoining a network that dropped much harder. */
        if (!s_ap_on && !s_ever_joined && now_us() > 45000000) ap_start();
    }
}

static void wifi_start(void)
{
    esp_netif_init();
    esp_event_loop_create_default();
    s_sta = esp_netif_create_default_wifi_sta();
    esp_netif_create_default_wifi_ap();
    esp_netif_set_hostname(s_sta, "emdx-stick");
    wifi_init_config_t wc = WIFI_INIT_CONFIG_DEFAULT();
    esp_wifi_init(&wc);
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL);
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event, NULL);
    wifi_config_t sc = {0};
    size_t n = sizeof sc.sta.ssid;
    if (nvs_get_str(s_nvs, "ssid", (char *)sc.sta.ssid, &n) == ESP_OK && sc.sta.ssid[0]) {
        n = sizeof sc.sta.password;
        nvs_get_str(s_nvs, "pass", (char *)sc.sta.password, &n);
        s_have_ssid = true;
        /* As FrameOS joins (fos_wifi.c): WPA2 or better, WPA3 either way, every
         * channel scanned and the strongest node of a mesh taken. */
        sc.sta.threshold.authmode = sc.sta.password[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
        sc.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
        sc.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
        sc.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
        esp_wifi_set_mode(WIFI_MODE_STA);
        esp_wifi_set_config(WIFI_IF_STA, &sc);
        lg("Wi-Fi: joining %s", (char *)sc.sta.ssid);
    } else {
        ap_start();
    }
    /* Channels 12 and 13 too (EU networks use them), and 20 MHz whatever the AP offers. */
    const wifi_country_t country = {.cc = "01", .schan = 1, .nchan = 13, .max_tx_power = 20,
                                    .policy = WIFI_COUNTRY_POLICY_MANUAL};
    esp_wifi_set_country(&country);
    esp_wifi_set_bandwidth(WIFI_IF_STA, WIFI_BW20);
    esp_wifi_start();
    esp_wifi_set_ps(WIFI_PS_NONE);
    xTaskCreate(net_task, "net", 3072, NULL, 3, NULL);
}

/* ------------------------------------------------------------ HTTP */

static void url_decode(char *s)
{
    char *o = s;
    for (; *s; s++) {
        if (*s == '+') *o++ = ' ';
        else if (*s == '%' && isxdigit((unsigned char)s[1]) && isxdigit((unsigned char)s[2])) {
            char h[3] = {s[1], s[2], 0};
            *o++ = (char)strtol(h, NULL, 16);
            s += 2;
        } else *o++ = *s;
    }
    *o = 0;
}

static bool query(httpd_req_t *r, const char *key, char *out, size_t n)
{
    char q[512];
    if (httpd_req_get_url_query_str(r, q, sizeof q) != ESP_OK) return false;
    if (httpd_query_key_value(q, key, out, n) != ESP_OK) return false;
    url_decode(out);
    return true;
}

static esp_err_t h_root(httpd_req_t *r)
{
    static char buf[3072];
    out_t o = {buf, 0, sizeof buf};
    outf(&o, "<!doctype html><meta name=viewport content='width=device-width'><title>EMDX stick</title>"
             "<body style='font-family:sans-serif'><h3>EMDX stick</h3><pre style='white-space:pre-wrap'>");
    status_text(&o);
    outf(&o, "</pre><p><a href='/cmd?c=replug'>Unplug and plug in again</a> &middot; <a href='/cmd?c=eject'>Eject</a> "
             "&middot; <a href='/cmd?c=insert'>Insert</a> &middot; <a href='/log'>Log</a></p>"
             "<form method=post action=/wifi><p>Wi-Fi network <input name=ssid><br>Password "
             "<input name=pass type=password><br><button>Join</button></p></form>");
    httpd_resp_set_type(r, "text/html");
    return httpd_resp_send(r, buf, (ssize_t)o.n);
}

static esp_err_t h_cmd(httpd_req_t *r)
{
    char c[200];
    if (!query(r, "c", c, sizeof c)) c[0] = 0;
    static char buf[2048];
    out_t o = {buf, 0, sizeof buf};
    run_cmd(c, &o);
    httpd_resp_set_type(r, "text/plain");
    return httpd_resp_send(r, buf, (ssize_t)o.n);
}

static esp_err_t h_log(httpd_req_t *r)
{
    char v[16];
    uint32_t from = query(r, "from", v, sizeof v) ? (uint32_t)strtoul(v, NULL, 10) : oldest_seq();
    if (from < oldest_seq()) from = oldest_seq();
    char next[16];
    snprintf(next, sizeof next, "%u", (unsigned)s_seq);
    httpd_resp_set_type(r, "text/plain");
    httpd_resp_set_hdr(r, "X-Next", next);
    char line[LOG_LEN + 16], text[LOG_LEN];
    uint32_t end = s_seq;
    for (uint32_t i = from; i < end; i++) {
        if (!log_line(i, text, sizeof text)) continue;
        int k = snprintf(line, sizeof line, "%u %s\n", (unsigned)i, text);
        if (httpd_resp_send_chunk(r, line, k) != ESP_OK) return ESP_FAIL;
    }
    return httpd_resp_send_chunk(r, NULL, 0);
}

static esp_err_t h_logfile(httpd_req_t *r)
{
    httpd_resp_set_type(r, "text/plain");
    static char buf[2048];
    const char *files[] = {"/log/old.txt", "/log/log.txt"};
    for (int i = 0; i < 2; i++) {
        FILE *f = fopen(files[i], "r");
        if (!f) continue;
        size_t k;
        while ((k = fread(buf, 1, sizeof buf, f)) > 0) {
            if (httpd_resp_send_chunk(r, buf, (ssize_t)k) != ESP_OK) {
                fclose(f);
                return ESP_FAIL;
            }
        }
        fclose(f);
    }
    return httpd_resp_send_chunk(r, NULL, 0);
}

static esp_err_t h_wifi(httpd_req_t *r)
{
    char body[256] = {0};
    int got = 0;
    while (got < (int)sizeof body - 1 && got < (int)r->content_len) {
        int k = httpd_req_recv(r, body + got, sizeof body - 1 - got);
        if (k <= 0) break;
        got += k;
    }
    char ssid[64] = {0}, pass[128] = {0};
    httpd_query_key_value(body, "ssid", ssid, sizeof ssid);
    httpd_query_key_value(body, "pass", pass, sizeof pass);
    url_decode(ssid);
    url_decode(pass);
    if (!ssid[0]) return httpd_resp_send(r, "no network name", HTTPD_RESP_USE_STRLEN);
    nvs_set_str(s_nvs, "ssid", ssid);
    nvs_set_str(s_nvs, "pass", pass);
    nvs_commit(s_nvs);
    lg("Wi-Fi: set to %s from the page", ssid);
    httpd_resp_send(r, "Saved. The stick restarts and joins the network.", HTTPD_RESP_USE_STRLEN);
    restart_soon(false);
    return ESP_OK;
}

static esp_err_t h_picture(httpd_req_t *r)
{
    uint32_t len = (uint32_t)r->content_len;
    char name[56], raw[64], replug[8];
    if (!query(r, "name", raw, sizeof raw)) snprintf(raw, sizeof raw, "picture.png");
    size_t j = 0;
    for (size_t i = 0; raw[i] && j < sizeof name - 1; i++)
        if (isalnum((unsigned char)raw[i]) || strchr("._-", raw[i])) name[j++] = raw[i];
    name[j] = 0;
    if (!j) snprintf(name, sizeof name, "picture.png");
    const char *why = len ? pics_begin(name, len) : "an empty body";
    if (why) {
        httpd_resp_set_status(r, "507 No Room");
        return httpd_resp_send(r, why, HTTPD_RESP_USE_STRLEN);
    }
    static uint8_t buf[4096];
    uint32_t got = 0;
    while (got < len) {
        int k = httpd_req_recv(r, (char *)buf, len - got > sizeof buf ? sizeof buf : len - got);
        if (k == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (k <= 0 || !pics_write(buf, (uint32_t)k)) return ESP_FAIL;
        got += (uint32_t)k;
    }
    if (!pics_end()) return httpd_resp_send_500(r);
    lg("uploaded %s, %u bytes, kept on flash", name, (unsigned)len);
    bool now = query(r, "replug", replug, sizeof replug) && replug[0] == '1';
    if (now) s_replug_req = (int32_t)C.gap_ms;
    return httpd_resp_send(r, now ? "kept; replugging\n" : "kept for the next plug-in\n", HTTPD_RESP_USE_STRLEN);
}

/* The disk's sectors as the host would read them: GET /sector?lba=N&n=K. */
static esp_err_t h_sector(httpd_req_t *r)
{
    char v[16];
    uint32_t lba = query(r, "lba", v, sizeof v) ? (uint32_t)strtoul(v, NULL, 10) : 0;
    uint32_t n = query(r, "n", v, sizeof v) ? (uint32_t)strtoul(v, NULL, 10) : 1;
    if (n < 1) n = 1;
    if (n > 256) n = 256;
    httpd_resp_set_type(r, "application/octet-stream");
    static uint8_t sec[512];
    for (uint32_t i = 0; i < n; i++) {
        disk_read(lba + i, sec);
        if (httpd_resp_send_chunk(r, (const char *)sec, sizeof sec) != ESP_OK) return ESP_FAIL;
    }
    return httpd_resp_send_chunk(r, NULL, 0);
}

static esp_err_t h_ota(httpd_req_t *r)
{
    const esp_partition_t *p = esp_ota_get_next_update_partition(NULL);
    esp_ota_handle_t h;
    if (!p || esp_ota_begin(p, OTA_WITH_SEQUENTIAL_WRITES, &h) != ESP_OK)
        return httpd_resp_send_500(r);
    static char buf[4096];
    int left = (int)r->content_len;
    while (left > 0) {
        int k = httpd_req_recv(r, buf, left > (int)sizeof buf ? (int)sizeof buf : left);
        if (k == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (k <= 0 || esp_ota_write(h, buf, (size_t)k) != ESP_OK) {
            esp_ota_abort(h);
            return httpd_resp_send_500(r);
        }
        left -= k;
    }
    if (esp_ota_end(h) != ESP_OK || esp_ota_set_boot_partition(p) != ESP_OK) return httpd_resp_send_500(r);
    lg("new firmware written to %s", p->label);
    httpd_resp_send(r, "ok, restarting\n", HTTPD_RESP_USE_STRLEN);
    restart_soon(false);
    return ESP_OK;
}

static void http_start(void)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.max_uri_handlers = 14;
    cfg.stack_size = 8192;
    cfg.lru_purge_enable = true;
    cfg.recv_wait_timeout = 30;
    httpd_handle_t s;
    if (httpd_start(&s, &cfg) != ESP_OK) {
        lg("the web server did not start");
        return;
    }
    const httpd_uri_t uris[] = {
        {.uri = "/", .method = HTTP_GET, .handler = h_root},
        {.uri = "/cmd", .method = HTTP_GET, .handler = h_cmd},
        {.uri = "/cmd", .method = HTTP_POST, .handler = h_cmd},
        {.uri = "/log", .method = HTTP_GET, .handler = h_log},
        {.uri = "/logfile", .method = HTTP_GET, .handler = h_logfile},
        {.uri = "/wifi", .method = HTTP_POST, .handler = h_wifi},
        {.uri = "/picture", .method = HTTP_PUT, .handler = h_picture},
        {.uri = "/picture", .method = HTTP_POST, .handler = h_picture},
        {.uri = "/sector", .method = HTTP_GET, .handler = h_sector},
        {.uri = "/ota", .method = HTTP_POST, .handler = h_ota},
    };
    for (size_t i = 0; i < sizeof uris / sizeof uris[0]; i++) httpd_register_uri_handler(s, &uris[i]);
}

/* ------------------------------------------------------------ start */

static const char *reset_reason(void)
{
    switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "power came on";
    case ESP_RST_BROWNOUT: return "the power sagged (brownout)";
    case ESP_RST_SW: return "a software restart";
    case ESP_RST_PANIC: return "a crash";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "a watchdog";
    case ESP_RST_USB: return "a USB reset";
    case ESP_RST_EXT: return "the reset pin";
    default: return "another reason";
    }
}

void app_main(void)
{
    setenv("TZ", TZ_RULE, 1);
    tzset();
    if (nvs_flash_init() != ESP_OK) {
        nvs_flash_erase();
        nvs_flash_init();
    }
    nvs_open("stick", NVS_READWRITE, &s_nvs);
    cfg_load();
    s_log_lock = xSemaphoreCreateMutex();
    s_lines = heap_caps_calloc(LOG_LINES, LOG_LEN, MALLOC_CAP_SPIRAM);
    esp_read_mac(s_mac, ESP_MAC_WIFI_STA);
    snprintf(s_serial, sizeof s_serial, "%02X%02X%02X%02X%02X%02X", s_mac[0], s_mac[1], s_mac[2], s_mac[3], s_mac[4],
             s_mac[5]);
    char prev[LOG_LEN] = {0};
    if (s_last_magic == LAST_MAGIC) memcpy(prev, s_last, LOG_LEN - 1);
    lg("boot %u: %s (reset codes %u/%u, reason %d); %s", (unsigned)g_boot, reset_reason(),
       (unsigned)esp_rom_get_reset_reason(0), (unsigned)esp_rom_get_reset_reason(1), (int)esp_reset_reason(), FIRMWARE);
    if (prev[0]) lg("the last line before this boot: %s", prev);
    esp_core_dump_summary_t *cd = malloc(sizeof *cd);
    if (cd && esp_core_dump_image_check() == ESP_OK && esp_core_dump_get_summary(cd) == ESP_OK) {
        char bt[160] = {0};
        size_t k = 0;
        for (uint32_t i = 0; i < cd->exc_bt_info.depth && i < 12 && k < sizeof bt - 12; i++)
            k += (size_t)snprintf(bt + k, sizeof bt - k, " 0x%08x", (unsigned)cd->exc_bt_info.bt[i]);
        lg("crash dump: task %s, PC 0x%08x, cause %u, address 0x%08x", cd->exc_task, (unsigned)cd->exc_pc,
           (unsigned)cd->ex_info.exc_cause, (unsigned)cd->ex_info.exc_vaddr);
        lg("crash backtrace:%s", bt);
        esp_core_dump_image_erase();
    }
    free(cd);
    disk_init();
    pics_init();
    xTaskCreatePinnedToCore(usb_task, "usb", 8192, NULL, 6, NULL, 1);
    xTaskCreate(log_task, "log", 6144, NULL, 2, NULL);
    wifi_start();
    http_start();
}
