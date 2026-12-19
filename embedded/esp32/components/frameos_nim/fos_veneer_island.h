/*
 * The veneer islands of the Nim runtime and QuickJS (fos_veneer_island_a.c,
 * fos_veneer_island_b.c, fos_veneer_island_c.c; tools/veneer_calls.py).
 *
 * Nim's generated C and QuickJS call the C library, the soft-float and
 * 64-bit helpers and the heap: functions in ROM (0x4000_0000) or IRAM
 * (0x4037_0000), 32 MB from the flash the callers run in. Each such call is
 * an L32R and a CALLX8, six bytes, where a CALL8 within 512 KB is three:
 * about 4,000 of them in the two archives (2026-12-02). main/fos_veneers.h
 * does this for the shell's hand-written C with a header; generated C (and
 * the calls GCC writes itself: a double's `+` is `__adddf3`) cannot take a
 * header, so tools/veneer_calls.py renames the calls in the archives'
 * objects before the link, to `fos_va_<name>`, `fos_vb_<name>` or
 * `fos_vc_<name>`, whichever island stands within a CALL8 of the object (it
 * puts the three islands into the link order itself, 640 KB apart).
 *
 * A veneer is `l32r a9, <target>; jx a9`: a CALL8 leaves the caller's a9
 * free until the callee's ENTRY and JX leaves PS.CALLINC as the CALL8 set
 * it, so the target runs exactly as if called directly (main/fos_veneers.h
 * says the same of the shell's). It is flash code: only objects with no
 * IRAM code of their own have their calls renamed, and only a name every use
 * of which in that object is a call (an address stays the function's own).
 * The -O2 modules (QuickJS's included) and fos_rows.c keep their direct calls. A name listed here that nothing
 * calls is dropped by --gc-sections.
 */
#pragma once

#define FOS_VENEER_ISLAND_TARGETS(X)                                          \
    /* the C library, in ROM */                                               \
    X(memcpy) X(memset) X(memmove) X(memcmp) X(memchr)                        \
    X(strlen) X(strnlen) X(strcmp) X(strncmp) X(strchr) X(strrchr)            \
    X(strcspn) X(strcpy) X(strdup)                                            \
    /* the heap and the rest, in IRAM */                                      \
    X(free) X(malloc) X(calloc) X(realloc)                                    \
    X(heap_caps_free) X(heap_caps_malloc) X(heap_caps_realloc)                \
    X(abort) X(__assert_func) X(__getreent)                                   \
    /* soft-float and 64-bit integer helpers, in ROM */                       \
    X(__adddf3) X(__subdf3) X(__muldf3) X(__divdf3)                           \
    X(__eqdf2) X(__nedf2) X(__gedf2) X(__gtdf2) X(__ledf2) X(__ltdf2)         \
    X(__unorddf2) X(__extendsfdf2) X(__truncdfsf2)                            \
    X(__floatsidf) X(__floatunsidf) X(__floatdidf) X(__floatundidf)           \
    X(__fixdfsi) X(__fixunsdfsi) X(__fixdfdi) X(__divsf3)                     \
    X(__divdi3) X(__moddi3) X(__udivdi3) X(__umoddi3)                         \
    X(__ashldi3) X(__ashrdi3) X(__lshrdi3) X(__bswapsi2)

/*
 * Island d serves ESP-IDF's own code and the toolchain's libm, which call ROM
 * and IRAM some 5,700 times (2026-12-17): the functions they call at least
 * four times, from tools/veneer_calls.py --idf's count, but for setjmp,
 * longjmp and the assembly entries of FreeRTOS and the interrupt levels.
 * The island stands in the middle of their code (the tool puts it into the
 * link order), and an object that sections.ld sends to IRAM, wholly or a
 * function of it, keeps its direct calls.
 */
#define FOS_VENEER_IDF_TARGETS(X)                                             \
    X(__adddf3) X(__ashldi3) X(__ashrdi3) X(__assert_func)                    \
    X(__atomic_compare_exchange_1) X(__atomic_compare_exchange_4)             \
    X(__atomic_fetch_add_2) X(__atomic_fetch_sub_8) X(__bswapdi2)             \
    X(__bswapsi2) X(__ctzdi2) X(__divdf3) X(__divdi3) X(__divsf3) X(__eqdf2)  \
    X(__extendsfdf2) X(__fixdfsi) X(__floatsidf) X(__floatunsidf) X(__gedf2)  \
    X(__getreent) X(__gtdf2) X(__ledf2) X(__lshrdi3) X(__ltdf2) X(__muldc3)   \
    X(__muldf3) X(__mulsc3) X(__nedf2) X(__popcountsi2) X(__subdf3)           \
    X(__truncdfsf2) X(__udivdi3) X(__umoddi3) X(__unorddf2) X(_lock_acquire)  \
    X(_lock_acquire_recursive) X(_lock_release) X(_lock_release_recursive)    \
    X(abort) X(adc_set_hw_calibration_code) X(atoi)                           \
    X(bootloader_flash_execute_command_common)                                \
    X(bootloader_flash_is_octal_mode_enabled) X(bt_osi_mem_calloc)            \
    X(bt_osi_mem_free) X(bzero) X(cache_hal_get_cache_line_size) X(calloc)    \
    X(esp_cache_get_alignment) X(esp_cache_msync) X(esp_clk_apb_freq)         \
    X(esp_clk_cpu_freq) X(esp_clk_tree_enable_src) X(esp_clk_xtal_freq)       \
    X(esp_cpu_compare_and_set) X(esp_crosscore_int_send_yield)                \
    X(esp_flash_encryption_enabled) X(esp_flash_erase_region)                 \
    X(esp_flash_read) X(esp_flash_write) X(esp_intr_disable)                  \
    X(esp_intr_disable_source) X(esp_intr_enable) X(esp_intr_enable_source)   \
    X(esp_log) X(esp_log_early_timestamp) X(esp_log_timestamp)                \
    X(esp_log_write) X(esp_pm_lock_acquire) X(esp_pm_lock_release)            \
    X(esp_psram_check_ptr_addr) X(esp_ptr_byte_accessible)                    \
    X(esp_ptr_dma_ext_capable) X(esp_ptr_executable) X(esp_ptr_external_ram)  \
    X(esp_random) X(esp_rom_crc32_le) X(esp_rom_delay_us)                     \
    X(esp_rom_get_reset_reason) X(esp_rom_gpio_connect_in_signal)             \
    X(esp_rom_gpio_connect_out_signal) X(esp_rom_gpio_pad_select_gpio)        \
    X(esp_rom_md5_final) X(esp_rom_md5_init) X(esp_rom_md5_update)            \
    X(esp_rom_opiflash_exec_cmd) X(esp_rom_output_to_channels)                \
    X(esp_rom_output_tx_one_char) X(esp_rom_output_tx_wait_idle)              \
    X(esp_rom_printf) X(esp_rom_route_intr_matrix)                            \
    X(esp_rom_software_reset_cpu) X(esp_rom_software_reset_system)            \
    X(esp_rom_spi_set_dtr_swap_mode) X(esp_sleep_execute_event_callbacks)     \
    X(esp_system_abort) X(esp_system_get_time) X(esp_timer_get_time)          \
    X(esp_timer_start_once) X(esp_timer_start_periodic) X(esp_timer_stop)     \
    X(ets_printf) X(free) X(gdma_hal_clear_intr) X(gdma_reset) X(gdma_start)  \
    X(gdma_stop) X(heap_caps_aligned_alloc) X(heap_caps_calloc)               \
    X(heap_caps_free) X(heap_caps_malloc) X(heap_caps_realloc) X(malloc)      \
    X(md5_vector) X(memcmp) X(memcpy) X(memmove) X(memset)                    \
    X(mmu_hal_map_region) X(mspi_timing_change_speed_mode_cache_safe)         \
    X(mspi_timing_config_set_flash_clock) X(nimble_port_get_dflt_eventq)      \
    X(pcTaskGetName) X(periph_rcc_acquire_enter) X(periph_rcc_acquire_exit)   \
    X(periph_rcc_enter) X(periph_rcc_exit) X(periph_rcc_release_enter)        \
    X(periph_rcc_release_exit) X(pvPortMalloc) X(qsort) X(realloc)            \
    X(regi2c_ctrl_read_reg_mask) X(regi2c_ctrl_write_reg)                     \
    X(regi2c_ctrl_write_reg_mask) X(rtc_clk_8m_enable) X(rtc_clk_cal)         \
    X(rtc_clk_cpu_freq_mhz_to_config) X(rtc_clk_freq_cal)                     \
    X(rtc_clk_slow_freq_get_hz) X(rtc_clk_slow_src_get)                       \
    X(rtc_clk_xtal_freq_get) X(rtc_time_us_to_slowclk)                        \
    X(spi_device_acquire_bus) X(spi_device_polling_transmit)                  \
    X(spi_device_release_bus) X(strcasecmp) X(strcasestr) X(strcat) X(strchr) \
    X(strcmp) X(strcpy) X(strdup) X(strlcpy) X(strlen) X(strncasecmp)         \
    X(strncmp) X(strncpy) X(strndup) X(strnlen) X(strrchr) X(strstr) X(strtol)\
    X(systimer_hal_counter_can_stall_by_cpu) X(systimer_hal_select_alarm_mode)\
    X(tlsf_alloc_overhead) X(tlsf_block_size) X(tlsf_get_pool)                \
    X(ulTaskGenericNotifyTake) X(uxListRemove) X(uxQueueMessagesWaiting)      \
    X(uxQueueSpacesAvailable) X(uxTaskPriorityGet) X(vListInitialise)         \
    X(vListInitialiseItem) X(vListInsert) X(vPortExitCritical) X(vPortFree)   \
    X(vPortYieldOtherCore) X(vQueueDelete) X(vRingbufferDelete)               \
    X(vRingbufferReturnItem) X(vTaskDelay) X(vTaskDelete)                     \
    X(vTaskInternalSetTimeOutState) X(vTaskPlaceOnEventList)                  \
    X(vTaskPrioritySet) X(wdt_hal_config_stage) X(wdt_hal_disable)            \
    X(wdt_hal_enable) X(wdt_hal_feed) X(wdt_hal_init) X(wdt_hal_is_enabled)   \
    X(wdt_hal_write_protect_disable) X(wdt_hal_write_protect_enable)          \
    X(xEventGroupClearBits) X(xEventGroupSetBits) X(xEventGroupWaitBits)      \
    X(xPortEnterCriticalTimeout) X(xPortInIsrContext)                         \
    X(xQueueCreateCountingSemaphore) X(xQueueCreateCountingSemaphoreStatic)   \
    X(xQueueCreateMutex) X(xQueueCreateMutexStatic) X(xQueueGenericCreate)    \
    X(xQueueGenericCreateStatic) X(xQueueGenericReset) X(xQueueGenericSend)   \
    X(xQueueGenericSendFromISR) X(xQueueGiveFromISR)                          \
    X(xQueueGiveMutexRecursive) X(xQueueReceive) X(xQueueReceiveFromISR)      \
    X(xQueueSemaphoreTake) X(xQueueTakeMutexRecursive) X(xRingbufferCreate)   \
    X(xRingbufferReceiveUpTo) X(xRingbufferSend) X(xTaskCheckForTimeOut)      \
    X(xTaskCreatePinnedToCore) X(xTaskGenericNotify) X(xTaskGenericNotifyWait)\
    X(xTaskGetCurrentTaskHandle) X(xTaskGetSchedulerState)                    \
    X(xTaskGetTickCount) X(xTaskRemoveFromEventList)

#if defined(__XTENSA__) && defined(FOS_VENEER_ISLAND)

#define FOS_VI_STR2(x) #x
#define FOS_VI_STR(x) FOS_VI_STR2(x)
#define FOS_VI_PREFIX "fos_v" FOS_VI_STR(FOS_VENEER_ISLAND) "_"

#define FOS_VENEER_ISLAND_ASM(name)                                           \
    __asm__(".pushsection .text." FOS_VI_PREFIX #name ",\"ax\",@progbits\n"   \
            ".literal_position\n"                                             \
            ".literal .L" FOS_VI_PREFIX #name ", " #name "\n"                 \
            ".align 4\n"                                                      \
            ".global " FOS_VI_PREFIX #name "\n"                               \
            ".type " FOS_VI_PREFIX #name ", @function\n"                      \
            FOS_VI_PREFIX #name ":\n"                                         \
            "l32r a9, .L" FOS_VI_PREFIX #name "\n"                            \
            "jx a9\n"                                                         \
            ".size " FOS_VI_PREFIX #name ", . - " FOS_VI_PREFIX #name "\n"    \
            ".popsection\n");

/* The name the build's `-u` pulls the island in by, whichever archive
 * comes first on the link line; it holds nothing. */
__asm__(".pushsection .text.fos_veneer_island_" FOS_VI_STR(FOS_VENEER_ISLAND) ",\"ax\",@progbits\n"
        ".global fos_veneer_island_" FOS_VI_STR(FOS_VENEER_ISLAND) "\n"
        "fos_veneer_island_" FOS_VI_STR(FOS_VENEER_ISLAND) ":\n"
        ".popsection\n");

#ifdef FOS_VENEER_ISLAND_IDF
FOS_VENEER_IDF_TARGETS(FOS_VENEER_ISLAND_ASM)
#else
FOS_VENEER_ISLAND_TARGETS(FOS_VENEER_ISLAND_ASM)
#endif

#endif
