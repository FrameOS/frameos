/* The USB disk panel (usb_disk_panel.h): TinyUSB's mass storage device over
 * the disk usb_disk_volume.c makes, which embedded/emdx-stick found a Samsung
 * EM32DX to read and show (that probe's README has what it saw). */

#include "usb_disk_panel.h"

#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "sdkconfig.h"

#if CONFIG_IDF_TARGET_ESP32S3 && __has_include("tusb.h")
#define FOS_USB_DISK 1
#else
#define FOS_USB_DISK 0
#endif

static const char *TAG = "usb_disk";

static fos_usb_disk_config_t s_config = {
    .folder = "",
    .file = FOS_USB_VOLUME_FILE_DEFAULT,
    .replug_ms = FOS_USB_DISK_REPLUG_MS,
    .read_wait_ms = FOS_USB_DISK_READ_WAIT_MS,
};
static int s_width = FOS_USB_DISK_WIDTH, s_height = FOS_USB_DISK_HEIGHT;
static void (*s_log)(const char *line) = NULL;

void fos_usb_disk_set_log(void (*log)(const char *line))
{
    s_log = log;
}

bool fos_usb_disk_available(void)
{
    return FOS_USB_DISK;
}

void fos_usb_disk_configure(const fos_usb_disk_config_t *config)
{
    if (!config) return;
    s_config = *config;
    if (!s_config.read_wait_ms) s_config.read_wait_ms = FOS_USB_DISK_READ_WAIT_MS;
    /* A folder FAT refuses is the root (the volume's rule), said once here. */
    if (s_config.folder[0] && !fos_usb_volume_name_ok(s_config.folder)) {
        ESP_LOGW(TAG, "\"%s\" is no folder name on a stick: the picture goes in the root", s_config.folder);
        s_config.folder[0] = 0;
    }
}

uint8_t fos_usb_disk_inks(void)
{
    return s_config.inks;
}

void fos_usb_disk_set_picture(int width, int height)
{
    if (width > 0 && height > 0) {
        s_width = width;
        s_height = height;
    }
}

void fos_usb_disk_clear(void) {}
void fos_usb_disk_sleep(void) {}

#if FOS_USB_DISK

#include "esp_heap_caps.h"
#include "esp_private/usb_phy.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "tusb.h"

/* What the host wrote: 256 sectors (128 KB of PSRAM). The EMDX writes a few:
 * a test file it deletes and a VXTStorage folder. */
#define OVERLAY_SECTORS 256u
/* How long a picture waits for a host to take the stick after it is put in. */
#define HOST_WAIT_MS 5000u
#define USB_TASK_STACK 4096
/* A swap (no replug): no disk for at least this long once the host has
 * asked and seen none, and at most the longer, whether it asked or not. */
#define SWAP_MIN_MS 1000
#define SWAP_MAX_MS 5000

/* The stick the host reads: the USB task's alone (tud_task runs the SCSI
 * callbacks there), changed there between pictures. */
static fos_usb_volume_t s_volume;
static bool s_present = false;    /* a picture is in: the medium is ready */
static bool s_attention = false;  /* the next TEST UNIT READY says the medium changed */
static bool s_swap_seen = false;  /* during a swap: the host asked and heard there is no disk */
static uint8_t *s_seen = NULL;
static size_t s_seen_len = 0;
static void *s_overlay = NULL;
static int64_t s_plugged_us = 0;

/* A picture on its way in: the caller's, until the USB task takes it. */
static SemaphoreHandle_t s_lock = NULL;
static fos_usb_picture_t s_pending;
static bool s_pending_set = false;
static uint8_t *s_pending_owned = NULL; /* a file the stick holds, released with the picture after it */
static void (*s_pending_release)(void *) = NULL;
static uint8_t *s_owned = NULL;
static void (*s_owned_release)(void *) = NULL;

/* Read by the caller's task, written by the USB task. */
static volatile bool s_running = false;
static volatile bool s_mounted = false;
static volatile uint32_t s_number = 0;     /* the picture the stick serves */
static volatile uint32_t s_whole = 0;      /* the last picture read to its end */
static volatile uint32_t s_read_ms = 0;
static volatile uint32_t s_file_bytes = 0;
/* Whether a host took the stick of the picture it serves (one that had it
 * when the picture went in did), and when, from its plug-in: not whether one
 * has it now, which a replug for the next picture says no to. */
static volatile bool s_host_took = false;
static volatile uint32_t s_host_ms = 0;
static uint32_t s_next_number = 0;
/* What fos_usb_disk_report says: the picture that went in last (its file and
 * size, under s_lock: the USB task writes them), what was said already (the
 * render task's), and why the stick did not start. */
static char s_said_file[2 * FOS_USB_VOLUME_NAME_MAX + 24];
static uint32_t s_said_number = 0, s_said_bytes = 0;
static const char *s_said_change = "";
/* A picture the next one replaced before the host read it whole: said as
 * `unread` even when the render task did not look while it was in. */
static uint32_t s_gone_number = 0, s_gone_after_ms = 0, s_gone_host_ms = 0;
static bool s_gone_took = false;
static uint32_t s_reported_in = 0, s_reported_out = 0, s_reported_unread = 0, s_reported_gone = 0;
static bool s_reported_start = false;
static const char *s_problem = NULL;
static char s_folder[FOS_USB_VOLUME_NAME_MAX];
static char s_file[FOS_USB_VOLUME_NAME_MAX];
static char s_extension[8];

static int64_t now_us(void)
{
    return esp_timer_get_time();
}

/* The pending picture, if any, becomes the stick's (the USB task). */
/* `change`: how it goes in, for the log: "first", "replug", "swap", or
 * "swap-unseen" (the host did not ask for the disk while it was out). */
static bool take_pending(const char *change)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool have = s_pending_set;
    fos_usb_picture_t pic = s_pending;
    uint8_t *owned = s_pending_owned;
    void (*release)(void *) = s_pending_release;
    s_pending_set = false;
    s_pending_owned = NULL;
    s_pending_release = NULL;
    xSemaphoreGive(s_lock);
    if (!have) return false;

    size_t seen = pic.file ? ((size_t)pic.file_len / FOS_USB_VOLUME_SECTOR + 8u) / 8u
                           : fos_usb_volume_seen_bytes(pic.width, pic.height);
    if (seen > s_seen_len) {
        uint8_t *grown = heap_caps_realloc(s_seen, seen, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (grown) {
            s_seen = grown;
            s_seen_len = seen;
        }
    }
    if (s_seen) memset(s_seen, 0, s_seen_len);
    fos_usb_volume_begin(&s_volume, &pic, s_seen_len >= seen ? s_seen : NULL, s_overlay,
                         s_overlay ? OVERLAY_SECTORS : 0);
    /* The file before is no longer on the stick. */
    if (s_owned && s_owned_release) s_owned_release(s_owned);
    s_owned = owned;
    s_owned_release = release;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_number && s_whole != s_number) {
        s_gone_number = s_number;
        s_gone_after_ms = (uint32_t)((now_us() - s_plugged_us) / 1000);
        s_gone_host_ms = s_host_ms;
        s_gone_took = s_host_took;
    }
    xSemaphoreGive(s_lock);
    s_present = true;
    s_plugged_us = now_us();
    s_file_bytes = s_volume.file_bytes;
    s_read_ms = 0;
    s_host_ms = 0;
    s_host_took = s_mounted;
    s_number = pic.number;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    snprintf(s_said_file, sizeof(s_said_file), "%s%s%s", s_volume.folder, s_volume.folder[0] ? "/" : "",
             s_volume.name);
    s_said_number = pic.number;
    s_said_bytes = s_volume.file_bytes;
    s_said_change = change;
    xSemaphoreGive(s_lock);
    return true;
}

static void usb_task(void *arg)
{
    (void)arg;
    bool off = false, swapping = false;
    int64_t off_at = 0, swap_at = 0;
    for (;;) {
        tud_task_ext(5, false);
        if (!off && !swapping) {
            bool pending;
            xSemaphoreTake(s_lock, portMAX_DELAY);
            pending = s_pending_set;
            xSemaphoreGive(s_lock);
            if (pending && !s_present) {
                /* Put in with its first picture: a stick, as any other. */
                take_pending("first");
                tud_connect();
            } else if (pending && s_config.replug_ms > 0) {
                /* Out and in again: the EMDX copies a stick's pictures
                 * when one is put in, and only then. */
                tud_disconnect();
                s_mounted = false;
                off = true;
                off_at = now_us();
            } else if (pending) {
                /* No replug: the disk is swapped in a stick that stays in,
                 * as a card reader's card is. No disk until the host has
                 * seen none, then the new one, which it is told changed.
                 * Told only that, a host may keep the folder it read: macOS
                 * did, and read the old name's sectors out of the new file. */
                s_present = false;
                s_swap_seen = false;
                swapping = true;
                swap_at = now_us();
            }
        }
        if (off && now_us() - off_at >= (int64_t)s_config.replug_ms * 1000) {
            take_pending("replug");
            tud_connect();
            off = false;
        }
        if (swapping) {
            int64_t gone_ms = (now_us() - swap_at) / 1000;
            if ((s_swap_seen && gone_ms >= SWAP_MIN_MS) || gone_ms >= SWAP_MAX_MS) {
                take_pending(s_swap_seen ? "swap" : "swap-unseen");
                s_attention = true;
                swapping = false;
            }
        }
    }
}

static bool start_stick(void)
{
    if (s_running) return true;
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (!s_lock) return false;
    if (!s_overlay) {
        s_overlay = heap_caps_calloc(1, fos_usb_volume_overlay_bytes(OVERLAY_SECTORS), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!s_overlay) ESP_LOGW(TAG, "no room to keep what the host writes: its writes are dropped");
    }
    /* The pads are the OTG controller's from here: main.c has told the
     * console (fos_usb_pads_claim), which offers no USB-Serial/JTAG channel,
     * whose driver would take them back. */
    usb_phy_handle_t phy;
    usb_phy_config_t config = {
        .controller = USB_PHY_CTRL_OTG,
        .target = USB_PHY_TARGET_INT,
        .otg_mode = USB_OTG_MODE_DEVICE,
        .otg_speed = USB_PHY_SPEED_FULL,
    };
    esp_err_t err = usb_new_phy(&config, &phy);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "the USB port would not start: %s", esp_err_to_name(err));
        s_problem = "the USB port would not start";
        return false;
    }
    if (!tusb_init()) {
        ESP_LOGE(TAG, "the USB stack would not start");
        s_problem = "the USB stack would not start";
        return false;
    }
    /* Off the bus until the first picture is in (usb_task): a host that
     * takes an empty stick looks once and does not look again when a disk
     * comes in. The EM32DX read a first picture that came within a few
     * seconds of the board's boot and never one that came 20 s later (a
     * render on the board, 2026-12-06). A host debounces a plug for 100 ms,
     * so the moment tusb_init was on the bus is not seen. */
    tud_disconnect();
    if (xTaskCreatePinnedToCore(usb_task, "fos_usb_disk", USB_TASK_STACK, NULL, 5, NULL, 0) != pdPASS) {
        ESP_LOGE(TAG, "no room for the USB task");
        s_problem = "no room for the USB task";
        return false;
    }
    s_problem = NULL;
    s_running = true;
    return true;
}

void fos_usb_disk_report(void)
{
    if (!s_log) return;
    char line[320];
    if (!s_reported_start && (s_running || s_problem)) {
        s_reported_start = true;
        if (s_running) {
            snprintf(line, sizeof(line),
                     "{\"event\":\"usb_disk:start\",\"source\":\"esp32\",\"folder\":\"%s\",\"replugMs\":%lu,"
                     "\"width\":%d,\"height\":%d}",
                     s_config.folder, (unsigned long)s_config.replug_ms, s_width, s_height);
        } else {
            snprintf(line, sizeof(line), "{\"event\":\"usb_disk:error\",\"source\":\"esp32\",\"error\":\"%s\"}",
                     s_problem);
        }
        s_log(line);
    }
    if (!s_running || !s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint32_t number = s_said_number, bytes = s_said_bytes;
    const char *change = s_said_change;
    char file[sizeof(s_said_file)];
    memcpy(file, s_said_file, sizeof(file));
    uint32_t gone = s_gone_number, gone_after = s_gone_after_ms, gone_host = s_gone_host_ms;
    bool gone_took = s_gone_took;
    xSemaphoreGive(s_lock);
    if (!number) return;
    /* Said once: here, or as the stick's own `unread` while it was in. */
    if (gone > s_reported_gone && gone == s_reported_unread) s_reported_gone = gone;
    if (gone > s_reported_gone) {
        s_reported_gone = gone;
        const char *why = gone_took                  ? "the next picture went in before the host read this one to its end"
                          : gone_after > HOST_WAIT_MS ? "no host took the stick: is the display awake, and not registered "
                                                        "in Samsung's app?"
                                                      : "the next picture went in before a host took the stick";
        snprintf(line, sizeof(line),
                 "{\"event\":\"usb_disk:unread\",\"source\":\"esp32\",\"picture\":%lu,\"afterMs\":%lu,"
                 "\"hostMs\":%lu,\"error\":\"%s\"}",
                 (unsigned long)gone, (unsigned long)gone_after, (unsigned long)gone_host, why);
        s_log(line);
    }
    if (number != s_reported_in) {
        s_reported_in = number;
        /* Names are FAT's (usb_disk_volume.h): no quote or backslash in them. */
        snprintf(line, sizeof(line),
                 "{\"event\":\"usb_disk:in\",\"source\":\"esp32\",\"picture\":%lu,\"file\":\"%s\","
                 "\"bytes\":%lu,\"change\":\"%s\"}",
                 (unsigned long)number, file, (unsigned long)bytes, change);
        s_log(line);
    }
    /* What the host did with it, once that is known, while the stick serves
     * it (a newer picture says its own). A host that reads it after an
     * `unread` (a display that woke late) is said too. */
    if (number == s_reported_out || s_number != number) return;
    if (s_whole == number) {
        snprintf(line, sizeof(line),
                 "{\"event\":\"usb_disk:read\",\"source\":\"esp32\",\"picture\":%lu,\"ms\":%lu,\"hostMs\":%lu}",
                 (unsigned long)number, (unsigned long)s_read_ms, (unsigned long)s_host_ms);
        s_reported_out = number;
        s_log(line);
        return;
    }
    if (number == s_reported_unread) return;
    int64_t since_ms = (now_us() - s_plugged_us) / 1000;
    const char *unread = !s_host_took && since_ms > HOST_WAIT_MS
        ? "no host took the stick: is the display awake, and not registered in Samsung's app?"
        : since_ms > (int64_t)s_config.read_wait_ms ? "the host did not read the picture to its end" : NULL;
    if (!unread) return;
    ESP_LOGW(TAG, "picture %lu: %s", (unsigned long)number, unread);
    snprintf(line, sizeof(line),
             "{\"event\":\"usb_disk:unread\",\"source\":\"esp32\",\"picture\":%lu,\"afterMs\":%lld,"
             "\"hostMs\":%lu,\"error\":\"%s\"}",
             (unsigned long)number, (long long)since_ms, (unsigned long)s_host_ms, unread);
    s_reported_unread = number;
    s_log(line);
}

int fos_usb_disk_init(void)
{
    if (s_config.sink) {
        if (!s_lock) s_lock = xSemaphoreCreateMutex();
        return s_lock ? 0 : -1;
    }
    return start_stick() ? 0 : -1;
}

/* Hands `pic` to the USB task and, with `wait`, waits: for a host to take
 * the stick, then for it to read the picture whole. A picture of the panel
 * buffer waits, the buffer being the canvas; a file the stick holds does not. */
static bool show(const fos_usb_picture_t *pic, uint8_t *owned, void (*release)(void *), bool wait)
{
    if (s_config.sink) {
        /* The same file the stick would have served, numbered the same. */
        fos_usb_picture_t sent = *pic;
        snprintf(s_folder, sizeof(s_folder), "%s", s_config.folder);
        snprintf(s_file, sizeof(s_file), "%s", s_config.file);
        sent.folder = s_folder;
        sent.name = s_file;
        sent.number = s_config.next_number ? s_config.next_number() : ++s_next_number;
        sent.serial = 0x46524D00u ^ sent.number;
        return s_config.sink(&sent, owned, release, wait);
    }
    if (!s_running && !start_stick()) return false;
    /* Before the lock: a new block of numbers is a write to NVS. */
    uint32_t next = s_config.next_number ? s_config.next_number() : ++s_next_number;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    /* A picture that never went in: this one goes in its place. */
    if (s_pending_set && s_pending_owned && s_pending_release) s_pending_release(s_pending_owned);
    s_pending = *pic;
    snprintf(s_folder, sizeof(s_folder), "%s", s_config.folder);
    snprintf(s_file, sizeof(s_file), "%s", s_config.file);
    s_pending.folder = s_folder;
    s_pending.name = s_file;
    s_pending.number = next;
    s_pending.serial = 0x46524D00u ^ s_pending.number;
    s_pending_owned = owned;
    s_pending_release = release;
    s_pending_set = true;
    uint32_t number = s_pending.number;
    xSemaphoreGive(s_lock);
    if (!wait) return true;

    int64_t start = now_us();
    int64_t wait_us = (int64_t)s_config.read_wait_ms * 1000;
    /* The picture goes in after the replug, or a swap's at most. */
    int64_t host_wait_us = (int64_t)((s_config.replug_ms ? s_config.replug_ms : SWAP_MAX_MS) + HOST_WAIT_MS) * 1000;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(50));
        int64_t waited = now_us() - start;
        /* What came of it is said by fos_usb_disk_report. */
        if (s_number == number && s_whole == number) return true;
        if (waited > host_wait_us && !(s_number == number && s_host_took)) return true;
        if (waited > wait_us) return true;
    }
}

void fos_usb_disk_display(uint8_t *buf)
{
    fos_usb_picture_t pic = {
        .pixels = buf,
        .width = (uint16_t)s_width,
        .height = (uint16_t)s_height,
        .turn = s_config.turn,
    };
    show(&pic, NULL, NULL, true);
}

bool fos_usb_disk_show_file(uint8_t *bytes, size_t len, const char *extension, void (*release)(void *))
{
    if (!bytes || !len) return false;
    if (!s_config.sink && !s_running && !start_stick()) return false;
    snprintf(s_extension, sizeof(s_extension), "%s", extension && *extension ? extension : "png");
    fos_usb_picture_t pic = {
        .file = bytes,
        .file_len = (uint32_t)len,
        .extension = s_extension,
    };
    return show(&pic, bytes, release, false);
}

void fos_usb_disk_status(fos_usb_disk_status_t *out)
{
    if (!out) return;
    out->running = s_running;
    out->host = s_mounted;
    out->number = s_number;
    out->read_whole = s_number != 0 && s_whole == s_number;
    out->read_ms = s_read_ms;
    out->file_bytes = s_file_bytes;
}

/* ------------------------------------------------------------ TinyUSB */

static tusb_desc_device_t const s_device = {
    .bLength = sizeof(tusb_desc_device_t),
    .bDescriptorType = TUSB_DESC_DEVICE,
    .bcdUSB = 0x0200,
    .bMaxPacketSize0 = CFG_TUD_ENDPOINT0_SIZE,
    .idVendor = 0x303A, /* Espressif's, as the probe's */
    .idProduct = 0x4055,
    .bcdDevice = 0x0100,
    .iManufacturer = 1,
    .iProduct = 2,
    .iSerialNumber = 3,
    .bNumConfigurations = 1,
};

static uint8_t const s_configuration[] = {
    TUD_CONFIG_DESCRIPTOR(1, 1, 0, TUD_CONFIG_DESC_LEN + TUD_MSC_DESC_LEN, 0, 500),
    TUD_MSC_DESCRIPTOR(0, 4, 0x01, 0x81, 64),
};

static const char *const s_strings[] = {NULL, "FrameOS", "FrameOS USB disk", "FRAMEOS0001", "FrameOS disk"};
static uint16_t s_string[34];

uint8_t const *tud_descriptor_device_cb(void)
{
    return (uint8_t const *)&s_device;
}

uint8_t const *tud_descriptor_configuration_cb(uint8_t index)
{
    (void)index;
    return s_configuration;
}

uint16_t const *tud_descriptor_string_cb(uint8_t index, uint16_t langid)
{
    (void)langid;
    size_t n;
    if (index == 0) {
        s_string[1] = 0x0409;
        n = 1;
    } else {
        if (index >= sizeof(s_strings) / sizeof(s_strings[0])) return NULL;
        const char *text = s_strings[index];
        n = strlen(text);
        if (n > 32) n = 32;
        for (size_t i = 0; i < n; i++) s_string[1 + i] = (uint8_t)text[i];
    }
    s_string[0] = (uint16_t)((TUSB_DESC_STRING << 8) | (2 * n + 2));
    return s_string;
}

void tud_mount_cb(void)
{
    s_mounted = true;
    if (!s_host_took) {
        s_host_ms = (uint32_t)((now_us() - s_plugged_us) / 1000);
        s_host_took = true;
    }
}

void tud_umount_cb(void)
{
    s_mounted = false;
}

void tud_suspend_cb(bool remote_wakeup_en)
{
    (void)remote_wakeup_en;
}

void tud_resume_cb(void) {}

void tud_msc_inquiry_cb(uint8_t lun, uint8_t vendor_id[8], uint8_t product_id[16], uint8_t product_rev[4])
{
    (void)lun;
    memcpy(vendor_id, "FrameOS ", 8);
    memcpy(product_id, "USB disk        ", 16);
    memcpy(product_rev, "1.0 ", 4);
}

bool tud_msc_test_unit_ready_cb(uint8_t lun)
{
    if (!s_present) {
        s_swap_seen = true;
        tud_msc_set_sense(lun, SCSI_SENSE_NOT_READY, 0x3A, 0x00);
        return false;
    }
    if (s_attention) {
        s_attention = false;
        tud_msc_set_sense(lun, SCSI_SENSE_UNIT_ATTENTION, 0x28, 0x00);
        return false;
    }
    return true;
}

void tud_msc_capacity_cb(uint8_t lun, uint32_t *block_count, uint16_t *block_size)
{
    (void)lun;
    *block_count = s_present ? FOS_USB_VOLUME_SECTORS : 0;
    *block_size = s_present ? FOS_USB_VOLUME_SECTOR : 0;
}

int32_t tud_msc_read10_cb(uint8_t lun, uint32_t lba, uint32_t offset, void *buffer, uint32_t bufsize)
{
    if (!s_present) {
        tud_msc_set_sense(lun, SCSI_SENSE_NOT_READY, 0x3A, 0x00);
        return -1;
    }
    uint32_t first = lba + offset / FOS_USB_VOLUME_SECTOR, count = bufsize / FOS_USB_VOLUME_SECTOR;
    uint8_t *out = buffer;
    for (uint32_t i = 0; i < count; i++) fos_usb_volume_read(&s_volume, first + i, out + i * FOS_USB_VOLUME_SECTOR);
    if (s_whole != s_number && fos_usb_volume_read_whole(&s_volume)) {
        s_read_ms = (uint32_t)((now_us() - s_plugged_us) / 1000);
        s_whole = s_number;
    }
    return (int32_t)bufsize;
}

int32_t tud_msc_write10_cb(uint8_t lun, uint32_t lba, uint32_t offset, uint8_t *buffer, uint32_t bufsize)
{
    if (!s_present) {
        tud_msc_set_sense(lun, SCSI_SENSE_NOT_READY, 0x3A, 0x00);
        return -1;
    }
    uint32_t first = lba + offset / FOS_USB_VOLUME_SECTOR, count = bufsize / FOS_USB_VOLUME_SECTOR;
    for (uint32_t i = 0; i < count; i++) {
        fos_usb_volume_write(&s_volume, first + i, buffer + i * FOS_USB_VOLUME_SECTOR);
    }
    return (int32_t)bufsize;
}

bool tud_msc_is_writable_cb(uint8_t lun)
{
    (void)lun;
    return true;
}

bool tud_msc_start_stop_cb(uint8_t lun, uint8_t power_condition, bool start, bool load_eject)
{
    (void)lun;
    (void)power_condition;
    (void)start;
    (void)load_eject;
    return true;
}

bool tud_msc_prevent_allow_medium_removal_cb(uint8_t lun, uint8_t prohibit_removal, uint8_t control)
{
    (void)lun;
    (void)prohibit_removal;
    (void)control;
    return true;
}

int32_t tud_msc_scsi_cb(uint8_t lun, uint8_t const scsi_cmd[16], void *buffer, uint16_t bufsize)
{
    switch (scsi_cmd[0]) {
    case 0x35: /* SYNCHRONIZE CACHE */
        return 0;
    case 0x5A: { /* MODE SENSE (10): not write-protected */
        uint8_t *b = buffer;
        uint16_t want = (uint16_t)(scsi_cmd[7] << 8 | scsi_cmd[8]);
        if (bufsize < 8) return -1;
        memset(b, 0, 8);
        b[1] = 6;
        return want < 8 ? want : 8;
    }
    default:
        tud_msc_set_sense(lun, SCSI_SENSE_ILLEGAL_REQUEST, 0x20, 0x00);
        return -1;
    }
}

#else /* no USB OTG device stack in this build */

int fos_usb_disk_init(void)
{
    ESP_LOGE(TAG, "this firmware has no USB disk (an ESP32-S3 has one)");
    return -1;
}

void fos_usb_disk_report(void)
{
    static bool said = false;
    if (said || !s_log) return;
    said = true;
    s_log("{\"event\":\"usb_disk:error\",\"source\":\"esp32\",\"error\":\"this firmware has no USB disk\"}");
}

void fos_usb_disk_display(uint8_t *buf)
{
    (void)buf;
}

bool fos_usb_disk_show_file(uint8_t *bytes, size_t len, const char *extension, void (*release)(void *))
{
    (void)bytes;
    (void)len;
    (void)extension;
    (void)release;
    return false;
}

void fos_usb_disk_status(fos_usb_disk_status_t *out)
{
    if (out) memset(out, 0, sizeof(*out));
}

#endif
