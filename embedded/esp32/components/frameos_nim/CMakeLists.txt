# FrameOS Nim runtime as an IDF component.
#
# build_nim.sh (in the project root) compiles frameos/src/embedded with
# `nim c --compileOnly --os:freertos --cpu:esp` and drops the generated C
# plus nimbase.h into nimcache/. When that directory exists we compile it;
# otherwise a stub keeps the firmware buildable (thin-client only).
file(GLOB NIM_GENERATED_SRCS "${CMAKE_CURRENT_LIST_DIR}/nimcache/*.c")

set(runtime_dir "${CMAKE_CURRENT_LIST_DIR}/../../../../frameos/src/frameos")

if(NIM_GENERATED_SRCS)
    idf_component_register(
        SRCS ${NIM_GENERATED_SRCS} "frameos_nim_glue.c" "fos_log_backoff.c" "fos_oom_policy.c" "fos_netguard.c" "fos_version.c" "fos_rows.c" "fos_dma_copy.c" "fos_js_io.c"
             "fos_heap_walk.c" "fos_log_ring.c" "fos_nim_free.c" "fos_inflate_image.c"
             "fos_veneer_island_a.c" "fos_veneer_island_b.c" "fos_veneer_island_c.c" "fos_veneer_island_d.c"
             # The runtime's own C, one file for every host (the Pi and the
             # preview compile it through the Nim module beside it).
             "${runtime_dir}/input/fos_input_state.c"
             "${runtime_dir}/utils/fos_exif.c"
             "${runtime_dir}/ui/fos_style.c"
             "${runtime_dir}/dispatch/fos_dispatch.c"
             "${runtime_dir}/ui/fos_ui_events.c"
             "${runtime_dir}/utils/fos_asset_colors.c"
             "${runtime_dir}/ui/fos_layout.c"
             "${runtime_dir}/../lib/fos_tz_rule.c"
        INCLUDE_DIRS "include"
        PRIV_INCLUDE_DIRS "nimcache" "${runtime_dir}/input" "${runtime_dir}/ui"
                          "${runtime_dir}/dispatch" "${runtime_dir}/utils" "${runtime_dir}/../lib"
        # frameos_quickjs: the Nim js_runtime binds QuickJS (include path +
        # fos_js_new_runtime); esp_http_client/mbedtls back the Nim HTTP HAL;
        # lwip is fos_netguard.c's getaddrinfo(); esp_netif tells a failed
        # connect apart from a station with no IP.
        PRIV_REQUIRES esp_timer pthread frameos_quickjs esp_http_client esp-tls mbedtls lwip esp_netif fatfs
    )
    # Nim's generated C is not warning-clean; it's machine output. Nim also
    # passes long* where the overflow builtins want int* (same width on
    # Xtensa) — GCC 14 makes that an error unless told otherwise.
    # implicit-function-declaration: Nim's os module emits lstat(), which
    # newlib doesn't declare; the glue provides a stat()-backed shim (SPIFFS
    # has no symlinks).
    target_compile_options(${COMPONENT_LIB} PRIVATE
        -w -Wno-error=incompatible-pointer-types
        -Wno-error=implicit-function-declaration
        -fno-strict-aliasing -fno-lto)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE FRAMEOS_NIM_ENABLED=1)
    # pixie's raster modules compile at -O2 instead of the image's -Os: an
    # animated logo's raster went from 31 to 26 ms on the SenseCAP Indicator.
    # The SVG, XML and string modules gained nothing and stay -Os
    # (docs/realtime-rendering.md). Nim names a module's C file after its
    # path, `@m` and `@s` for the separators (`@m..@s..@spixie@ssrc@spixie@spaths`),
    # and nixpkgs' Nim (the flox dev shell) ROT13s that name (`@z..@f..@fcvkvr@ffep
    # @fcvkvr@fcnguf`): each module is listed both ways. Until 2026-11-10 only
    # the ROT13 names were, so a build with the official Nim (the Docker image,
    # CI, every release) compiled all of these at -Os: DVD Logo Bounce on the
    # SenseCAP ran ~5 ms a frame slower than on the flox bench builds of #626.
    # ci_build_image.sh checks the image it builds took -O2 for each.
    # The price, measured 2026-11-10: +38.5 KB of flash (images +14.0 K, paths
    # +12.7 K, blends +6.8 K, common +2.9 K). Worth it: these loops are every
    # frame of an animation and most of a render. Find bytes elsewhere before
    # taking a module off this list (docs/esp32-image-size.md).
    set(FRAMEOS_NIM_HOT_MODULES
        "@spixie@spaths.nim.c"     "@fcvkvr@fcnguf.nim.c"     # pixie/paths: flattening, coverage, fills
        "@spixie@simages.nim.c"    "@fcvkvr@fvzntrf.nim.c"    # pixie/images
        "@spixie@sblends.nim.c"    "@fcvkvr@foyraqf.nim.c"    # pixie/blends
        "@spixie@sinternal.nim.c"  "@fcvkvr@fvagreany.nim.c"  # pixie/internal
        "@spixie@srgb565.nim.c"    "@fcvkvr@feto565.nim.c"    # pixie/rgb565
        "@spixie@scommon.nim.c"    "@fcvkvr@fpbzzba.nim.c"    # pixie/common
        "@spixie@spaints.nim.c"    "@fcvkvr@fcnvagf.nim.c"    # pixie/paints: a gradient's rows
        "@sframeos@sutils@sresample.nim.c" "@fsenzrbf@fhgvyf@ferfnzcyr.nim.c" # frameos/utils/resample: zoomPan's frame
        "@sframeos@sjs_runtime@spixel_ops.nim.c" "@fsenzrbf@fwf_ehagvzr@fcvkry_bcf.nim.c" # frameos/js_runtime/pixel_ops: frameos.pixels
        "@sframeos@sjs_runtime@styped_ops.nim.c" "@fsenzrbf@fwf_ehagvzr@fglcrq_bcf.nim.c") # frameos/js_runtime/typed_ops: frameos.ops
    # The image is built without the assembler's branch-target alignment
    # (-mno-target-align, the project's CMakeLists.txt); these loops keep it.
    set(FRAMEOS_NIM_HOT_OPTIONS "-O2")
    if(CONFIG_IDF_TARGET_ARCH_XTENSA)
        list(APPEND FRAMEOS_NIM_HOT_OPTIONS "-mtarget-align")
    endif()
    foreach(src ${NIM_GENERATED_SRCS})
        set(is_hot FALSE)
        foreach(hot ${FRAMEOS_NIM_HOT_MODULES})
            string(FIND "${src}" "${hot}" at)
            if(NOT at EQUAL -1)
                set(is_hot TRUE)
            endif()
        endforeach()
        if(is_hot)
            set_source_files_properties("${src}" PROPERTIES COMPILE_OPTIONS "${FRAMEOS_NIM_HOT_OPTIONS}")
        elseif((CONFIG_IDF_TARGET_ESP32S3 OR CONFIG_IDF_TARGET_ESP32S31) AND FOS_COLD_OPTIONS)
            # The cold modules without the -Os passes that cost them bytes:
            # five on the S3, three of them on the ESP32-S31
            # (FOS_COLD_OPTIONS, the project's CMakeLists.txt).
            set_source_files_properties("${src}" PROPERTIES COMPILE_OPTIONS "${FOS_COLD_OPTIONS}")
        endif()
    endforeach()
    if(CONFIG_IDF_TARGET_ESP32S3 AND FOS_COLD_OPTIONS)
        # The layout's arithmetic was a cold Nim module's before it was C
        # (ui/layout.nim), and is built as one.
        set_source_files_properties("${runtime_dir}/ui/fos_layout.c" PROPERTIES COMPILE_OPTIONS "${FOS_COLD_OPTIONS}")
    endif()
    # One copy of each function the archive holds more than once: Nim's
    # hooks of types with the same shape and generics made again per module,
    # renamed to one name and made weak, so the link keeps one
    # (tools/fold_identical_code.py, about 20 KB; docs/esp32-image-size.md).
    # Run on the archive as it is made, so every link reads it folded. The
    # hot modules keep their own copies.
    idf_build_get_property(fold_python PYTHON)
    set(fold_keep "")
    foreach(hot ${FRAMEOS_NIM_HOT_MODULES})
        list(APPEND fold_keep "--keep=${hot}")
    endforeach()
    add_custom_command(TARGET ${COMPONENT_LIB} POST_BUILD
        COMMAND "${fold_python}" "${CMAKE_CURRENT_LIST_DIR}/../../tools/fold_identical_code.py"
                --objcopy "${CMAKE_OBJCOPY}" --ar "${CMAKE_AR}" ${fold_keep}
                "$<TARGET_FILE:${COMPONENT_LIB}>"
        VERBATIM)
    # A scene's HTTPS request resumes the TLS session of its host's last one:
    # every handshake goes through the glue's __wrap_mbedtls_ssl_handshake,
    # where mbedTLS hands a session over (frameos_nim_glue.c "TLS sessions
    # resumed"). -u: the only reference is esp-tls's.
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=mbedtls_ssl_handshake" "-u __wrap_mbedtls_ssl_handshake")
    # TLS 1.3 is offered to a host that refused 1.2 and to nobody else, and
    # the frame's own HTTPS server never speaks it (frameos_nim_glue.c "A host
    # that wants TLS 1.3"): mbedTLS's server half of it stays out of the link.
    if(CONFIG_MBEDTLS_SSL_PROTO_TLS1_3)
        target_link_libraries(${COMPONENT_LIB} INTERFACE
            "-Wl,--wrap=mbedtls_ssl_config_defaults" "-u __wrap_mbedtls_ssl_config_defaults")
        # What ESP-IDF 5.5 needs besides (TLS13_IDF5 in the glue). ESP-IDF
        # wraps the server half itself: on 5.5 the project's CMakeLists.txt
        # hands that wrap the glue's refusal for the real step, on 6.1 it stays
        # in the image (the ESP32-S31's 4032 KB slot has the room). mbedTLS 4
        # has no such signal, and locks of its own around PSA.
        if(IDF_VERSION_MAJOR LESS 6)
            target_link_libraries(${COMPONENT_LIB} INTERFACE
                "-u fos_tls13_no_server_step"
                "-Wl,--wrap=mbedtls_ssl_conf_tls13_enable_signal_new_session_tickets"
                "-u __wrap_mbedtls_ssl_conf_tls13_enable_signal_new_session_tickets"
                "-Wl,--wrap=psa_crypto_init" "-u __wrap_psa_crypto_init")
        endif()
    endif()
    # The hand-written C that stands among the shell's objects (link_order.txt)
    # calls ROM and IRAM through the shell's veneers (main/fos_veneers.h,
    # test_esp32_veneers.py). None of it is IRAM code; fos_rows.c, whose
    # helper runs on the other core beside the raster loops, and
    # fos_dma_copy.c, whose callback runs in the DMA's IRAM interrupt, stay out.
    if(CONFIG_IDF_TARGET_ARCH_XTENSA)
        set_property(SOURCE "frameos_nim_glue.c" "fos_netguard.c" "fos_js_io.c" "fos_log_ring.c"
            APPEND PROPERTY COMPILE_OPTIONS "-include" "${CMAKE_CURRENT_LIST_DIR}/../../main/fos_veneers.h")
        # The generated C and QuickJS call ROM and IRAM through the veneer
        # islands (fos_veneer_island.h): tools/veneer_calls.py, a step before
        # the link (the project's CMakeLists.txt), renames the calls and puts
        # the islands in the link order. -u: nothing names an island until
        # then. The -O2 modules, QuickJS's and fos_rows.c keep their direct
        # calls.
        target_link_libraries(${COMPONENT_LIB} INTERFACE
            "-u fos_veneer_island_a" "-u fos_veneer_island_b" "-u fos_veneer_island_c")
        set(veneer_keep "fos_rows.c" "fos_dma_copy.c" "quickjs_hot.c")
        foreach(hot ${FRAMEOS_NIM_HOT_MODULES})
            list(APPEND veneer_keep "${hot}")
        endforeach()
        idf_build_set_property(FOS_VENEER_KEEP "${veneer_keep}")
    endif()
else()
    # fos_netguard.c is in both branches on purpose: fos_cloud.c arms the
    # private-network policy unconditionally, so a thin-client image that
    # dropped this file would fail to link.
    idf_component_register(
        SRCS "frameos_nim_stub.c" "fos_stub_log.c" "fos_inflate_image.c" "fos_netguard.c" "fos_version.c" "fos_heap_walk.c" "fos_log_ring.c"
        INCLUDE_DIRS "include"
        PRIV_REQUIRES lwip esp_timer esp_http_client esp-tls mbedtls
    )
    message(STATUS "frameos_nim: no nimcache/, building stub (run build_nim.sh)")
endif()

# fos_heap_walk.c asks one heap for a block (heap_private.h, its list of them).
idf_component_get_property(heap_dir heap COMPONENT_DIR)
set_source_files_properties("fos_heap_walk.c" PROPERTIES INCLUDE_DIRECTORIES "${heap_dir}"
    COMPILE_DEFINITIONS MULTI_HEAP_FREERTOS)
