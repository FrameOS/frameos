#include "fos_usb_cdc.h"

#if FOS_USB_CDC

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/lock.h>
#include <sys/stat.h>
#include <unistd.h>

#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_vfs.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "soc/lp_system_reg.h"
#include "soc/soc.h"
#include "tinyusb.h"
#include "tinyusb_cdc_acm.h"
#include "tinyusb_default_config.h"

#include "fos_restart.h"
#include "fos_usb_reset.h"

static const char *TAG = "usb_cdc";

#define CDC_ITF TINYUSB_CDC_ACM_0
/* The stdout mirror's path: a VFS of this file's own (mux_*). */
#define MUX_PATH "/dev/fos_cdc"
/* How long a write waits for room before the host counts as not reading. */
#define STALL_MS 50

static bool s_up = false;
static SemaphoreHandle_t s_rx;
/* Set at the console's first read. The port is up from the top of app_main
 * (main.c), the console a while later (90 s on a first boot, which formats
 * /state). What the host sends meanwhile is dropped: a browser flasher probes
 * `usb_api status` every few seconds while it waits, and kept, every probe
 * would be answered at once when the console came, after the one the flasher
 * took, in front of the replies to what it sends next. Dropped, a board still
 * booting answers nothing, as one whose port is not up yet does. */
static volatile bool s_reading = false;
static uint32_t s_dropped = 0;

/* ------------------------------------------------------------ the reset */

static portMUX_TYPE s_reset_lock = portMUX_INITIALIZER_UNLOCKED;
static fos_usb_reset_state_t s_reset;
static esp_timer_handle_t s_reset_timer;
static volatile bool s_restarting = false;

static uint32_t now_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

/* On a task of its own: esp_restart() runs FrameOS's shutdown hooks on the
 * caller's stack (fos_restart.h). A moment first, so the host's control
 * request is answered before the port goes. */
static void reset_task(void *arg)
{
    bool download = arg != NULL;
    vTaskDelay(pdMS_TO_TICKS(20));
    if (download) REG_SET_BIT(LP_SYSTEM_REG_SYS_CTRL_REG, LP_SYSTEM_REG_FORCE_DOWNLOAD_BOOT);
    esp_restart();
}

static void reset_now(fos_usb_reset_t what)
{
    if (what == FOS_USB_RESET_NONE || s_restarting) return;
    s_restarting = true;
    printf("usb: %s asked for on the USB port's control lines\n",
           what == FOS_USB_RESET_DOWNLOAD ? "the download mode" : "a reset");
    if (xTaskCreate(reset_task, "usb_reset", FOS_RESTART_TASK_STACK,
                    what == FOS_USB_RESET_DOWNLOAD ? (void *)1 : NULL, 10, NULL) != pdPASS) {
        if (what == FOS_USB_RESET_DOWNLOAD) REG_SET_BIT(LP_SYSTEM_REG_SYS_CTRL_REG, LP_SYSTEM_REG_FORCE_DOWNLOAD_BOOT);
        esp_restart();
    }
}

static void reset_timer_cb(void *arg)
{
    (void)arg;
    portENTER_CRITICAL(&s_reset_lock);
    fos_usb_reset_t what = fos_usb_reset_poll(&s_reset, now_ms());
    portEXIT_CRITICAL(&s_reset_lock);
    reset_now(what);
}

static void on_line_state(int itf, cdcacm_event_t *event)
{
    (void)itf;
    bool dtr = event->line_state_changed_data.dtr;
    bool rts = event->line_state_changed_data.rts;
    portENTER_CRITICAL(&s_reset_lock);
    fos_usb_reset_t what = fos_usb_reset_lines(&s_reset, dtr, rts, now_ms());
    bool releasing = s_reset.releasing;
    portEXIT_CRITICAL(&s_reset_lock);
    if (what != FOS_USB_RESET_NONE) {
        esp_timer_stop(s_reset_timer);
        reset_now(what);
    } else if (releasing) {
        /* EN went up: a plain reset unless IO0 follows within the grace. */
        esp_timer_stop(s_reset_timer);
        esp_timer_start_once(s_reset_timer, (FOS_USB_RESET_GRACE_MS + 5) * 1000);
    }
}

/* ---------------------------------------------------------------- input */

static void on_rx(int itf, cdcacm_event_t *event)
{
    (void)itf;
    (void)event;
    if (!s_reading) {
        /* In TinyUSB's own task: this read arms the endpoint where no packet
         * is being copied (FOS_USB_CDC_CORE). */
        uint8_t sink[64];
        size_t got = 0;
        while (tinyusb_cdcacm_read(CDC_ITF, sink, sizeof(sink), &got) == ESP_OK && got > 0) s_dropped += got;
        return;
    }
    xSemaphoreGive(s_rx);
}

int fos_usb_cdc_read(uint8_t *buf, size_t len, TickType_t ticks)
{
    if (!s_up) return -1;
    if (!s_reading) {
        s_reading = true;
        if (s_dropped) ESP_LOGI(TAG, "dropped %u bytes sent before the console started", (unsigned)s_dropped);
    }
    TickType_t start = xTaskGetTickCount();
    for (;;) {
        size_t got = 0;
        if (tinyusb_cdcacm_read(CDC_ITF, buf, len, &got) == ESP_OK && got > 0) return (int)got;
        TickType_t waited = xTaskGetTickCount() - start;
        if (waited >= ticks) return 0;
        xSemaphoreTake(s_rx, ticks - waited);
    }
}

/* --------------------------------------------------------------- output */

static _lock_t s_write_lock;
static int s_console_fd = -1;
static bool s_stalled = false;

/* Bytes into the port's FIFO: what fits now, then, while the host reads, the
 * rest as it drains. A port nobody reads stays full: the first write that
 * finds it so waits STALL_MS, and the rest is dropped until there is room. */
static void cdc_put(const uint8_t *data, size_t len)
{
    int64_t last_progress = esp_timer_get_time();
    while (len > 0) {
        size_t queued = tinyusb_cdcacm_write_queue(CDC_ITF, data, len);
        if (queued > 0) {
            s_stalled = false;
            data += queued;
            len -= queued;
            last_progress = esp_timer_get_time();
            continue;
        }
        tud_cdc_n_write_flush(CDC_ITF);
        if (s_stalled || esp_timer_get_time() - last_progress > STALL_MS * 1000) {
            s_stalled = true;
            return;
        }
        vTaskDelay(1);
    }
}

static ssize_t mux_write(int fd, const void *data, size_t size)
{
    (void)fd;
    if (s_console_fd >= 0) {
        /* The UART (and USB-Serial/JTAG) as before: IDF's console. */
        const uint8_t *p = data;
        size_t left = size;
        while (left > 0) {
            ssize_t n = write(s_console_fd, p, left);
            if (n <= 0) break;
            p += n;
            left -= (size_t)n;
        }
    }
    if (!s_restarting) {
        _lock_acquire(&s_write_lock);
        const uint8_t *p = data;
        size_t start = 0;
        for (size_t i = 0; i < size; i++) {
            if (p[i] != '\n') continue;
            if (i > start) cdc_put(p + start, i - start);
            cdc_put((const uint8_t *)"\r\n", 2);
            start = i + 1;
        }
        if (size > start) cdc_put(p + start, size - start);
        tud_cdc_n_write_flush(CDC_ITF);
        _lock_release(&s_write_lock);
    }
    return (ssize_t)size;
}

static int mux_open(const char *path, int flags, int mode)
{
    (void)path;
    (void)flags;
    (void)mode;
    return 0;
}

static int mux_close(int fd)
{
    (void)fd;
    return 0;
}

static int mux_fstat(int fd, struct stat *st)
{
    (void)fd;
    memset(st, 0, sizeof(*st));
    st->st_mode = S_IFCHR;
    return 0;
}

static int mux_fcntl(int fd, int cmd, int arg)
{
    (void)fd;
    (void)arg;
    if (cmd == F_GETFL) return O_WRONLY;
    if (cmd == F_SETFL) return 0;
    errno = ENOSYS;
    return -1;
}

static esp_err_t mirror_stdout(void)
{
    static const esp_vfs_fs_ops_t ops = {
        .write = &mux_write,
        .open = &mux_open,
        .close = &mux_close,
        .fstat = &mux_fstat,
        .fcntl = &mux_fcntl,
    };
    esp_err_t err = esp_vfs_register_fs(MUX_PATH, &ops, ESP_VFS_FLAG_STATIC, NULL);
    if (err != ESP_OK) return err;
    s_console_fd = open("/dev/console", O_WRONLY);
    fflush(stdout);
    fflush(stderr);
    if (!freopen(MUX_PATH, "w", stdout) || !freopen(MUX_PATH, "w", stderr)) return ESP_FAIL;
    /* A line at a time, as the console's stdout was. */
    setvbuf(stdout, NULL, _IOLBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);
    return ESP_OK;
}

/* ---------------------------------------------------------------- start */

esp_err_t fos_usb_cdc_start(void)
{
    if (s_up) return ESP_OK;
    s_rx = xSemaphoreCreateBinary();
    if (!s_rx) return ESP_ERR_NO_MEM;
    const esp_timer_create_args_t timer_args = {
        .callback = reset_timer_cb,
        .name = "usb_reset",
    };
    esp_err_t err = esp_timer_create(&timer_args, &s_reset_timer);
    if (err != ESP_OK) return err;

    tinyusb_config_t usb = TINYUSB_DEFAULT_CONFIG();
    usb.task.xCoreID = FOS_USB_CDC_CORE;
    usb.task.priority = FOS_USB_CDC_TASK_PRIORITY;
    err = tinyusb_driver_install(&usb);
    if (err != ESP_OK) return err;
    const tinyusb_config_cdcacm_t acm = {
        .cdc_port = CDC_ITF,
        .callback_rx = on_rx,
        .callback_line_state_changed = on_line_state,
    };
    err = tinyusb_cdcacm_init(&acm);
    if (err != ESP_OK) return err;
    s_up = true;
    err = mirror_stdout();
    if (err != ESP_OK) {
        /* Said on the port too: the log line goes to the UART alone, and a
         * port that reads its commands and answers none looks like a dead
         * USB stack (the VFS table was full, 2026-12-03). */
        ESP_LOGE(TAG, "stdout is not mirrored to the USB port: %s", esp_err_to_name(err));
        static const char note[] = "console: stdout is not mirrored to this port, commands run unanswered\r\n";
        cdc_put((const uint8_t *)note, sizeof(note) - 1);
    }
    return ESP_OK;
}

#endif
