#include "fos_restart.h"

#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"

/* FrameOS's hooks before a restart (fos_restart.h): one of ESP-IDF's five
 * shutdown handlers, whatever the number of modules that need one. */

#define FOS_RESTART_HOOKS_MAX 10

static const char *TAG = "fos_restart";
static fos_restart_hook_t s_hooks[FOS_RESTART_HOOKS_MAX];
static int s_count = 0;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;

/* Newest first, as esp_restart() runs ESP-IDF's handlers. Nothing else runs
 * by then that could add one. */
static void run_hooks(void)
{
    for (int i = s_count - 1; i >= 0; i--) s_hooks[i]();
}

bool fos_on_restart(fos_restart_hook_t hook)
{
    if (hook == NULL) return false;
    bool known = false;
    bool first = false;
    bool full = false;
    taskENTER_CRITICAL(&s_lock);
    for (int i = 0; i < s_count && !known; i++) known = s_hooks[i] == hook;
    if (!known) {
        if (s_count < FOS_RESTART_HOOKS_MAX) {
            s_hooks[s_count++] = hook;
            first = s_count == 1;
        } else {
            full = true;
        }
    }
    taskEXIT_CRITICAL(&s_lock);
    if (full) {
        ESP_LOGW(TAG, "no room for another restart hook (FOS_RESTART_HOOKS_MAX %d)", FOS_RESTART_HOOKS_MAX);
        return false;
    }
    if (first) {
        esp_err_t err = esp_register_shutdown_handler(run_hooks);
        if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
            ESP_LOGW(TAG, "restart hooks not registered: %s", esp_err_to_name(err));
        }
    }
    return true;
}

#if CONFIG_IDF_TARGET_ESP32S3
#include "esp_attr.h"
#include "esp_cpu.h"
#include "esp_ipc_isr.h"
#include "soc/extmem_reg.h"

/* A restart waits for the data cache's preload. ESP-IDF's RGB panel driver
 * starts one after every bounce buffer it refills (the next lines of the
 * frame buffer, from PSRAM: on the Advance 7.0", 32 KB some 1,400 times a
 * second), and ESP-IDF 5.5's esp_restart_noos resets the other core and
 * turns the instruction cache off without waiting for it: with a preload in
 * flight the preload never ends and the cache never comes to rest, and the
 * RTC watchdog resets the whole chip a second later, rst:0x10
 * (RTCWDT_RTC_RST) where a restart says rst:0xc. Breadcrumbs through a copy
 * of esp_restart_noos put every such hang in Cache_Disable_ICache's wait for
 * the cache state to read idle, with EXTMEM_DCACHE_PRELOAD_CTRL saying a
 * preload ran and was not done (the Advance 7.0" with the Scene store up,
 * one restart in eight to fifteen; the hardware bench, 2026-12-11). Linked in
 * place of esp_restart_noos (-Wl,--wrap, main/CMakeLists.txt): the other
 * core waits first in the IPC interrupt, which masks the panel's, so no new
 * preload starts, and the one in flight is let finish (a few hundred
 * microseconds; bounded, after which it goes on as before). After a panic
 * the stall was let go (esp_ipc_isr_stall_abort) and asks nothing. In IRAM:
 * a panic may come here with the caches off. */
#define RESTART_PRELOAD_WAIT_CYCLES 4800000u /* 20 ms at 240 MHz */

void __real_esp_restart_noos(void) __attribute__((noreturn));

void IRAM_ATTR __attribute__((noreturn)) __wrap_esp_restart_noos(void)
{
    esp_ipc_isr_stall_other_cpu();
    const uint32_t start = esp_cpu_get_cycle_count();
    while ((REG_READ(EXTMEM_DCACHE_PRELOAD_CTRL_REG) & (EXTMEM_DCACHE_PRELOAD_ENA | EXTMEM_DCACHE_PRELOAD_DONE)) ==
               EXTMEM_DCACHE_PRELOAD_ENA &&
           esp_cpu_get_cycle_count() - start < RESTART_PRELOAD_WAIT_CYCLES) {
    }
    __real_esp_restart_noos();
}
#endif
