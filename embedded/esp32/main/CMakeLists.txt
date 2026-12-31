# cJSON is IDF's `json` on 5.5 and the registry's espressif/cjson on 6.x
# (main/idf_component.yml): the ESP32-S31 builds on 6.x.
if(IDF_VERSION_MAJOR GREATER_EQUAL 6)
    set(fos_json_component espressif__cjson)
else()
    set(fos_json_component json)
endif()

idf_component_register(
    SRCS
        "main.c"
        "fos_cpu.c"
        "fos_board.c"
        "fos_buttons.c"
        "fos_button_timing.c"
        "fos_buzzer.c"
        "fos_buzzer_pcm.c"
        "fos_piezo.c"
        "fos_frontlight.c"
        "fos_tone.c"
        "fos_sound.c"
        # The frame's volume, one file for every host: frameos/src/frameos/audio
        # (docs/audio.md "One volume, one mute").
        "../../../frameos/src/frameos/audio/fos_volume.c"
        "fos_restart.c"
        "fos_dma_pool.c"
        "fos_led.c"
        "fos_i2c.c"
        "fos_charger.c"
        "fos_climate.c"
        "fos_gauge.c"
        "fos_imu.c"
        # What the accelerometer's readings mean, shared with the Android
        # frame's driver: frameos/src/frameos/motion (docs/accelerometer.md).
        "../../../frameos/src/frameos/motion/fos_motion.c"
        "fos_rotation.c"
        "fos_touch.c"
        "fos_usb_pads.c"
        "fos_usj_attach.c"
        "fos_usb_reset.c"
        "fos_usb_cdc.c"
        "fos_hid_report.c"
        "fos_bt.c"
        "fos_codec.c"
        # Sound (docs/audio.md "ESP32"): the player and the recorder over the
        # mixer every host compiles (frameos/src/frameos/audio).
        "fos_audio_ring.c"
        "fos_audio_stream.c"
        "fos_audio_net.c"
        "fos_audio_pcm.c"
        "fos_audio_player.c"
        "fos_id3.c"
        "fos_wav_read.c"
        "fos_record.c"
        "../../../frameos/src/frameos/audio/fos_mix.c"
        "../../../frameos/src/frameos/audio/fos_wav.c"
        "fos_rtc.c"
        "fos_voice_binding.c"
        "fos_voice_hold.c"
        "fos_mic.c"
        "fos_voice.c"
        "fos_wake.c"
        "fos_panic_note.c"
        "fos_power.c"
        "fos_config.c"
        "fos_config_parse.c"
        "fos_framebuffer.c"
        "fos_wifi.c"
        "fos_wifi_networks.c"
        "fos_frame_settings.c"
        "fos_store.c"
        "fos_code.c"
        "fos_store_scan.c"
        "fos_http_body.c"
        "fos_scene_meta.c"
        "fos_scene_pieces.c"
        "fos_http.c"
        "fos_animation.c"
        "fos_press.c"
        "fos_boot_scene.c"
        "fos_client.c"
        "fos_render_pull.c"
        "fos_render_relay.c"
        "fos_checkin.c"
        "fos_cloud.c"
        "fos_mdc.c"
        "fos_emdx.c"
        # The provider URL rules, one file for every host, beside the cloud
        # link's rules (fos_cloud_link.h, a header): frameos/src/frameos/cloud.
        # The Linux runtime's client compiles the same two
        # (cloud/docs/cloud-frames.md "One set of rules for both clients").
        "../../../frameos/src/frameos/cloud/fos_url_guard.c"
        "fos_cloud_contract.c"
        "fos_json.c"
        "fos_json_guard.c"
        "fos_ota.c"
        "fos_ota_download.c"
        "fos_minisig.c"
        "fos_status_screen.c"
        "fos_panel_draw.c"
        "fos_lan_access.c"
        "fos_console.c"
        "fos_scenes.c"
        "fos_scene_state.c"
        "fos_scene_store.c"
        "fos_slot_cache.c"
        "fos_commands.c"
        "fos_backend_http.c"
        "fos_tls.c"
        "fos_tls_dates.c"
        "fos_events.c"
        "fos_input.c"
        "fos_events_gen.c"
        "fos_schedule.c"
        "fos_settings.c"
        "fos_settings_table.c"
        "fos_tz.c"
        "fos_battery.c"
        "fos_battery_filter.c"
        "fos_assets.c"
        "fos_assets_path.c"
        "fos_assets_sd.c"
        "fos_assets_flash.c"
        "fos_spiffs_gc.c"
        "fos_spiffs_footprint.c"
        "fos_state_fs.c"
        "fos_state_migrate.c"
        "fos_spiffs_read.c"
        "fos_state_usage.c"
        "fos_sd_probe.c"
        "fos_sd_diskio.c"
        "fos_sscanf.c"
        "fos_strtod.c"
        "fos_printf.c"
        "fos_cxx_new.c"
    PRIV_INCLUDE_DIRS
        "../../../frameos/src/frameos/motion"
        "../../../frameos/src/frameos/audio"
        "../../../frameos/src/frameos/cloud"
        "../../../frameos/src/frameos/schedule"
    PRIV_REQUIRES
        nvs_flash
        esp_wifi
        esp_netif
        esp_event
        esp_timer
        esp_adc
        esp_http_server
        esp_https_server
        esp_http_client
        esp-tls
        app_update
        spi_flash
        ${fos_json_component}
        mbedtls
        console
        driver
        esp_driver_i2c
        esp_driver_gpio
        esp_driver_ledc
        esp_driver_i2s
        esp_driver_spi
        esp_driver_uart
        esp_driver_usb_serial_jtag
        esp_driver_sdspi
        esp_hw_support
        hal
        soc
        spiffs
        joltwallet__littlefs
        vfs
        fatfs
        sdmmc
        esp_driver_sdmmc
        frameos_display
        frameos_nim
        frameos_quickjs
        monocypher
        minimp3
        bt
)

# Calls to ROM and IRAM go through veneers in flash (fos_veneers.h): a
# CALL8 where a call was an L32R, a CALLX8 and a literal. Not from a file
# with IRAM code, which must not call flash: test_esp32_veneers.py holds
# every main/*.c that says IRAM_ATTR to this list.
# The -Os passes that cost bytes here, five on the S3 and three of them on
# the ESP32-S31 (FOS_COLD_OPTIONS, the project's CMakeLists.txt).
if((CONFIG_IDF_TARGET_ESP32S3 OR CONFIG_IDF_TARGET_ESP32S31) AND FOS_COLD_OPTIONS)
    target_compile_options(${COMPONENT_LIB} PRIVATE ${FOS_COLD_OPTIONS})
endif()

if(CONFIG_IDF_TARGET_ESP32S3)
    get_target_property(fos_veneered_srcs ${COMPONENT_LIB} SOURCES)
    list(FILTER fos_veneered_srcs INCLUDE REGEX "\\.c$")
    list(FILTER fos_veneered_srcs EXCLUDE REGEX "/?(fos_buzzer_pcm|fos_codec|fos_led|fos_mic|fos_restart|fos_touch)\\.c$")
    set_source_files_properties(${fos_veneered_srcs} PROPERTIES
        COMPILE_OPTIONS "-include;${CMAKE_CURRENT_LIST_DIR}/fos_veneers.h")
    # Their helpers called once stay calls: put into the one caller they
    # cost these files 1.7 KB (longer jumps, more spills), measured a file at
    # a time; most others are smaller with them put in.
    set_property(SOURCE fos_buttons.c fos_client.c fos_emdx.c fos_scenes.c fos_settings.c fos_store.c fos_voice.c
        APPEND PROPERTY COMPILE_OPTIONS "-fno-inline-functions-called-once")
endif()

# The setup page (fos_http.c's GET /) is setup_page.html gzipped here and
# served with Content-Encoding: gzip (tools/gzip_setup_page.py).
set(FOS_SETUP_PAGE_GZ "${CMAKE_CURRENT_BINARY_DIR}/setup_page.html.gz")
add_custom_command(
    OUTPUT "${FOS_SETUP_PAGE_GZ}"
    COMMAND ${python} "${CMAKE_CURRENT_LIST_DIR}/../tools/gzip_setup_page.py"
            "${CMAKE_CURRENT_LIST_DIR}/setup_page.html" "${FOS_SETUP_PAGE_GZ}"
    DEPENDS "${CMAKE_CURRENT_LIST_DIR}/setup_page.html" "${CMAKE_CURRENT_LIST_DIR}/../tools/gzip_setup_page.py"
    VERBATIM)
add_custom_target(fos_setup_page_gz DEPENDS "${FOS_SETUP_PAGE_GZ}")
add_dependencies(${COMPONENT_LIB} fos_setup_page_gz)
target_add_binary_data(${COMPONENT_LIB} "${FOS_SETUP_PAGE_GZ}" BINARY)

# The 8 MB ESP32-S3 image has no SPIFFS (docs/esp32-image-size.md "The 8 MB
# image without SPIFFS"): a /state that still holds one is moved to LittleFS
# at the mount (fos_state_migrate.c), in place or, when it is too full for
# that, over the spare app slot. The bigger layouts move theirs in place too,
# but have no spare slot that holds all of it, and the 4 MB one has no flash
# to spare: those keep SPIFFS for a /state that stays one.
if(CONFIG_IDF_TARGET_ESP32S3 AND CONFIG_PARTITION_TABLE_CUSTOM_FILENAME STREQUAL "partitions.csv")
    set(FOS_STATE_LITTLEFS_ONLY 1)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE "FOS_STATE_LITTLEFS_ONLY=1")
endif()

# esp_spiffs_gc's SPIFFS_gc goes through fos_spiffs_gc.c, which erases the
# blocks holding only deleted pages before SPIFFS collects by erase age. It
# reads the partition's counters, so it compiles against SPIFFS's own
# headers (private to the spiffs component).
idf_build_get_property(fos_idf_path IDF_PATH)
set_source_files_properties(fos_spiffs_gc.c PROPERTIES
    INCLUDE_DIRECTORIES "${fos_idf_path}/components/spiffs/spiffs/src")
# -u: the only reference is esp_spiffs.c's, which the archive scan can pass.
if(NOT FOS_STATE_LITTLEFS_ONLY)
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=SPIFFS_gc" "-u __wrap_SPIFFS_gc")
endif()
# LittleFS's erases are counted on their way to the flash, so /state's used
# figure is not a walk of the file system each time (fos_state_fs.c).
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=littlefs_esp_part_erase"
    "-u __wrap_littlefs_esp_part_erase")
# And what a mount answered, so a passing failure writes over nothing.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=lfs_mount" "-u __wrap_lfs_mount")
if(NOT FOS_STATE_LITTLEFS_ONLY)
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=SPIFFS_mount" "-u __wrap_SPIFFS_mount")
endif()

# A deep sleep that keeps the touch controller's VDD_SPI reset pad powered
# (the reTerminal E1003's GPIO48) goes through fos_touch.c's
# __wrap_rtc_sleep_init, which keeps SDIO_PD_EN clear: IDF's deep sleep
# offers no other way to keep the domain up. -u: the only reference is
# sleep_modes.c's, in an archive linked after main.
if(CONFIG_IDF_TARGET_ESP32S3)
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=rtc_sleep_init" "-u __wrap_rtc_sleep_init")
endif()

# A file opened with fopen gets a buffer of 512 bytes at most (fos_state_fs.c):
# LittleFS's block had it take 4 KB of internal RAM.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=_fstat_r" "-u __wrap__fstat_r")

# A panic goes through fos_panic_note.c first, which notes where it stopped
# for the next boot's wake line (the S31's TinyUSB console never shows IDF's
# panic output). -u: the only reference is panic_handler.c's, in esp_system,
# linked after main.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_panic_handler"
    "-u __wrap_esp_panic_handler")

# The internal RAM kept for DMA stays out of malloc()'s reach (fos_dma_pool.c).
# The wrap holds only while ESP-IDF's startup calls this function: a renamed
# one would give the pool to malloc() again and the link would say nothing.
if(CONFIG_SPIRAM)
    file(READ "${fos_idf_path}/components/freertos/app_startup.c" fos_app_startup)
    if(NOT fos_app_startup MATCHES "esp_psram_extram_reserve_dma_pool\\(CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL\\)")
        message(FATAL_ERROR "ESP-IDF's app_startup.c no longer calls esp_psram_extram_reserve_dma_pool: "
            "see main/fos_dma_pool.c")
    endif()
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_psram_extram_reserve_dma_pool"
        "-u __wrap_esp_psram_extram_reserve_dma_pool")
endif()

# A restart on the S3 lets the data cache's preload finish first
# (fos_restart.c): the RGB panel driver starts one after every bounce buffer,
# and esp_restart_noos turning the cache off under one hung until the RTC
# watchdog reset the chip. -u: the references are esp_system's, linked after
# main.
if(CONFIG_IDF_TARGET_ESP32S3)
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_restart_noos"
        "-u __wrap_esp_restart_noos")
endif()

# sscanf and siscanf go through fos_sscanf.c: cJSON's "%lg" read-back is
# strtod there and tzset's five TZ formats are read by its integer scanner,
# so neither of newlib's scanf engines (9.6 + 8.3 KB) is linked.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=sscanf" "-Wl,--wrap=siscanf" "-u __wrap_sscanf")

# strtod goes to fos_strtod.c, which reads a number with QuickJS's js_atod:
# newlib's own and the big-number arithmetic behind it (7.8 KB) are never
# linked. Nim's parseFloat, cJSON, the settings and the console are its callers.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=strtod" "-u __wrap_strtod")

# Every TLS client attaches the certificate bundle; the name goes to
# fos_tls.c, which attaches it and then puts the firmware's rule for
# certificate dates in front of its verify callback (fos_tls_dates.h). By the
# linker, so a client added later cannot be written without it.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_crt_bundle_attach"
    "-u __wrap_esp_crt_bundle_attach")

# The printf family goes through fos_printf.c's formatter (doubles by QuickJS's
# js_dtoa): newlib's two copies of its own (_vfprintf_r for FILEs,
# _svfprintf_r for strings, 11-13 KB each) and the dtoa behind them are never
# linked.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=printf" "-Wl,--wrap=fprintf"
    "-Wl,--wrap=vprintf" "-Wl,--wrap=vfprintf" "-Wl,--wrap=snprintf" "-Wl,--wrap=vsnprintf"
    "-Wl,--wrap=sprintf" "-Wl,--wrap=asprintf" "-Wl,--wrap=vasprintf" "-u __wrap_vprintf")

# NVS's new[] (std::nothrow) and delete[] are fos_cxx_new.c's: libstdc++'s
# pull in the C++ exception runtime and type_info classes (1.5 KB) for a catch
# that cannot run. -u: NVS is linked after main, so the definitions must be in.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-u _ZnajRKSt9nothrow_t")

# Default panel for a local development build. All panel drivers are
# compiled in regardless; this only picks the boot-time default before
# `set panel` / the setup portal / NVS override it. The published release
# images leave it unset ("none").
if(DEFINED ENV{FRAMEOS_SELECTED_PANEL}
   AND NOT "$ENV{FRAMEOS_SELECTED_PANEL}" STREQUAL ""
   AND NOT "$ENV{FRAMEOS_SELECTED_PANEL}" STREQUAL "none")
    target_compile_definitions(${COMPONENT_LIB} PRIVATE
        "FRAMEOS_ENV_DEFAULT_PANEL=\"$ENV{FRAMEOS_SELECTED_PANEL}\"")
endif()

# Boot-time memory attribution (main.c BOOTMEM), the C-side companion to the
# Nim -d:memProbe. FRAMEOS_BOOTMEM=1 in the environment at configure time
# compiles the per-init-step PSRAM logging in.
if(DEFINED ENV{FRAMEOS_BOOTMEM} AND "$ENV{FRAMEOS_BOOTMEM}" STREQUAL "1")
    target_compile_definitions(${COMPONENT_LIB} PRIVATE "FRAMEOS_BOOTMEM=1")
endif()
