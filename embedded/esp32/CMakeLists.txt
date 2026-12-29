cmake_minimum_required(VERSION 3.16)

# The app version baked into the image descriptor and reported everywhere the
# firmware identifies itself: `frameos_version` at cloud enrollment and in
# every `hello` (main/fos_cloud.c), the local /api status payload
# (main/fos_http.c), and the OTA "is there something newer" comparison.
#
# Without this ESP-IDF falls through PROJECT_VER → version.txt → `git
# describe` → the literal string "1", and since this tree carries neither of
# the first two, EVERY build — released or local — reported "1". A fleet of
# ESP32 frames all claiming version "1" cannot be told apart in the workspace,
# and a version-gated update check against it is meaningless.
#
# Read from the repo's versions.json (the same `frameos` version the Pi
# images and the backend report), with the `+<sha>` build suffix stripped so
# the value matches what a buildroot frame reports. FRAMEOS_VERSION in the
# environment wins, for builds that happen outside a checkout. Parsed with a
# regex rather than string(JSON …) because that needs CMake 3.19 and ESP-IDF
# only asks for 3.16. Must be set BEFORE project().
if(DEFINED ENV{FRAMEOS_VERSION} AND NOT "$ENV{FRAMEOS_VERSION}" STREQUAL "")
    set(PROJECT_VER "$ENV{FRAMEOS_VERSION}")
else()
    set(FRAMEOS_VERSIONS_JSON "${CMAKE_CURRENT_LIST_DIR}/../../versions.json")
    if(EXISTS "${FRAMEOS_VERSIONS_JSON}")
        file(READ "${FRAMEOS_VERSIONS_JSON}" FRAMEOS_VERSIONS_CONTENT)
        # The character class excludes '+', which is what drops the build sha.
        string(REGEX MATCH "\"frameos\"[ \t]*:[ \t]*\"([^\"+]+)"
               FRAMEOS_VERSION_MATCH "${FRAMEOS_VERSIONS_CONTENT}")
        if(CMAKE_MATCH_1)
            set(PROJECT_VER "${CMAKE_MATCH_1}")
        endif()
    endif()
endif()
if(NOT DEFINED PROJECT_VER)
    # Better than IDF's "1": says plainly that this image cannot be placed.
    set(PROJECT_VER "0.0.0-unknown")
endif()
message(STATUS "FrameOS ESP32 app version: ${PROJECT_VER}")

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
# Five of GCC's -Os passes cost bytes on the S3 in code no loop waits on:
# forward propagation, tail merging, loop-invariant motion, caller saves and
# the dominator optimizations, measured over the Nim runtime's cold modules
# and the shell (−11.4 KB: docs/esp32-image-size.md, "Five passes off"). The
# components that take them (frameos_nim's modules that are not hot, main)
# read this list; the -O2 modules, QuickJS, the display drivers and ESP-IDF
# keep every pass (ci_build_image.sh checks the hot modules).
set(FOS_COLD_OPTIONS
    -fno-forward-propagate -fno-tree-tail-merge -fno-move-loop-invariants
    -fno-caller-saves -fno-tree-dominator-opts)
# The ESP32-S31 builds on ESP-IDF 6.1, with registry components the S3 and
# C3 images do not take (esp_tinyusb, and cJSON, which 6.x moved out of IDF):
# a component lock of its own, so neither build re-solves the other's.
if(IDF_TARGET STREQUAL "esp32s31")
    idf_build_set_property(DEPENDENCIES_LOCK "${CMAKE_CURRENT_LIST_DIR}/dependencies.lock.esp32s31")
    # Its RISC-V code is smaller without three of the five (tail merging,
    # loop-invariant motion, caller saves) and bigger without the other two,
    # each measured over the same modules (docs/esp32-image-size.md, "The
    # ESP32-S31, by itself"). Its cold set is those three.
    set(FOS_COLD_OPTIONS -fno-tree-tail-merge -fno-move-loop-invariants -fno-caller-saves)
endif()
# ESP-IDF's Wi-Fi libraries reach the link as Espressif built them, and the
# linker cannot shorten their code: tools/relax_prebuilt.py says why, and
# writes a copy it can. The link takes the copies. add_prebuilt_library is
# ESP-IDF's function for a library that comes built
# (tools/cmake/utilities.cmake); CMake keeps a function that is defined again
# under its name with an underscore. Xtensa only: the mark is its assembler's.
set(FOS_RELAX_PREBUILT "${CMAKE_CURRENT_LIST_DIR}/tools/relax_prebuilt.py")
set(FOS_RELAXED_LIBS net80211 pp core coexist)
if(IDF_TARGET STREQUAL "esp32s3")
    function(add_prebuilt_library target_name lib_path)
        if(target_name IN_LIST FOS_RELAXED_LIBS)
            get_filename_component(lib_path "${lib_path}" ABSOLUTE BASE_DIR "${CMAKE_CURRENT_LIST_DIR}")
            set(fos_copy "${CMAKE_BINARY_DIR}/fos_relaxed/lib${target_name}.a")
            idf_build_get_property(fos_python PYTHON)
            execute_process(
                COMMAND "${fos_python}" "${FOS_RELAX_PREBUILT}" "${lib_path}" "${fos_copy}"
                RESULT_VARIABLE fos_relaxed)
            if(NOT fos_relaxed EQUAL 0)
                message(FATAL_ERROR "tools/relax_prebuilt.py failed on ${lib_path}")
            endif()
            set_property(GLOBAL APPEND PROPERTY FOS_RELAXED "${target_name}")
            set(lib_path "${fos_copy}")
        endif()
        _add_prebuilt_library(${target_name} "${lib_path}" ${ARGN})
    endfunction()
endif()
project(frameos_esp32)

# Code layout on Xtensa (the S3; the C3's RISC-V image is 1.4 MB and has
# neither problem). Both measured in docs/esp32-image-size.md, "Calls,
# alignment and strings" (2026-11-18).
if(CONFIG_IDF_TARGET_ESP32S3)
    # A CALL8 is 3 bytes and reaches 512 KB; a call further than that stays
    # the 6-byte L32R + CALLX8 that -mlongcalls emits. link_order.txt names
    # FrameOS's objects in an order that keeps callers near what they call
    # (tools/link_order.py writes it from a finished build): a third of the
    # image's calls were long, a tenth are. quickjs_hot.txt puts QuickJS's
    # hot functions together, so that they do not share the instruction
    # cache's sets by chance (tools/quickjs_hot.py writes it).
    set(FOS_LINK_ORDER_LD "${CMAKE_BINARY_DIR}/link_order.ld")
    idf_build_get_property(fos_python PYTHON)
    execute_process(
        COMMAND "${fos_python}" "${CMAKE_CURRENT_LIST_DIR}/tools/link_order.py" emit
                --order "${CMAKE_CURRENT_LIST_DIR}/link_order.txt"
                --nimcache "${CMAKE_CURRENT_LIST_DIR}/components/frameos_nim/nimcache"
                --hot "${CMAKE_CURRENT_LIST_DIR}/quickjs_hot.txt"
                --out "${FOS_LINK_ORDER_LD}"
        RESULT_VARIABLE FOS_LINK_ORDER_RESULT)
    if(NOT FOS_LINK_ORDER_RESULT EQUAL 0)
        message(FATAL_ERROR "tools/link_order.py emit failed")
    endif()
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
        "${CMAKE_CURRENT_LIST_DIR}/link_order.txt" "${CMAKE_CURRENT_LIST_DIR}/quickjs_hot.txt"
        "${CMAKE_CURRENT_LIST_DIR}/tools/link_order.py")
    target_link_options(${CMAKE_PROJECT_NAME}.elf PRIVATE
        "-Wl,--section-ordering-file=${FOS_LINK_ORDER_LD}")
    set_property(TARGET ${CMAKE_PROJECT_NAME}.elf APPEND PROPERTY LINK_DEPENDS "${FOS_LINK_ORDER_LD}")

    # The copies of the Wi-Fi libraries were made as ESP-IDF named them
    # (above, before project()). An ESP-IDF that names them another way would
    # link the originals without a word and give the bytes back.
    get_property(fos_relaxed GLOBAL PROPERTY FOS_RELAXED)
    foreach(fos_lib net80211 pp)
        if(NOT fos_lib IN_LIST fos_relaxed)
            message(FATAL_ERROR "lib${fos_lib}.a did not come through add_prebuilt_library: see FOS_RELAXED_LIBS")
        endif()
    endforeach()
    # The toolchain's newlib the same way. Its copies stand in a directory
    # given to the linker with -L, which ld searches before the toolchain's
    # for every -l whatever its place: the link's own -lc and -lm take them.
    # The library copied is the one that link would take (the no-rtti
    # multilib). libm's copy is the one tools/veneer_calls.py renames calls
    # in, below: this makes it first.
    foreach(fos_newlib libc.a libm.a)
        execute_process(
            COMMAND "${CMAKE_CXX_COMPILER}" "@${CMAKE_BINARY_DIR}/toolchain/cxxflags"
                    "@${CMAKE_BINARY_DIR}/toolchain/ldflags" -print-file-name=${fos_newlib}
            OUTPUT_VARIABLE fos_toolchain_lib OUTPUT_STRIP_TRAILING_WHITESPACE)
        if(NOT IS_ABSOLUTE "${fos_toolchain_lib}" OR NOT EXISTS "${fos_toolchain_lib}")
            message(FATAL_ERROR "the toolchain's ${fos_newlib} was not found (${fos_toolchain_lib})")
        endif()
        execute_process(
            COMMAND "${fos_python}" "${FOS_RELAX_PREBUILT}" "${fos_toolchain_lib}"
                    "${CMAKE_BINARY_DIR}/fos_veneered/${fos_newlib}"
            RESULT_VARIABLE fos_relaxed)
        if(NOT fos_relaxed EQUAL 0)
            message(FATAL_ERROR "tools/relax_prebuilt.py failed on ${fos_toolchain_lib}")
        endif()
    endforeach()
    target_link_options(${CMAKE_PROJECT_NAME}.elf PRIVATE "-L${CMAKE_BINARY_DIR}/fos_veneered")
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${FOS_RELAX_PREBUILT}")

    # The assembler widens 2-byte instructions to 3 so that branch targets
    # land on a word boundary (a taken branch to an instruction that straddles
    # one costs a cycle), and the linker keeps that alignment when it shrinks
    # a call, by widening something else. Neither for the image: denser code
    # measured faster on the SenseCAP, not slower (the instruction cache is
    # what the frame rate waits for). The modules built at -O2 because their
    # loops are the frame rate still ask the assembler for it
    # (-mtarget-align on those files in components/frameos_nim and
    # components/frameos_quickjs); the linker's --size-opt is one flag for
    # the whole link.
    idf_build_set_property(COMPILE_OPTIONS "-mno-target-align" APPEND)
    target_link_options(${CMAKE_PROJECT_NAME}.elf PRIVATE "-Wl,--size-opt")

    # libm's public name for each of these is a wrapper: it calls the
    # function, then looks at the argument and the result again to set errno
    # (after every sqrt two soft-float compares, around pow twelve calls).
    # Nothing that calls them reads errno (QuickJS's Math, pixie, the color
    # and layout modules, the mixer), and the number is the function's own:
    # main/tests/libm_names.c holds every wrapper to the function under it on
    # the toolchain's newlib, and the firmware job's QEMU leg runs it. So the
    # names are the functions, and the wrappers are not linked. A newlib
    # without one of the functions fails this link, and says which.
    set(FOS_LIBM_NAMES acos asin acosh atanh cosh sinh exp log log10 sqrt pow fmod hypot atan2
                       acosf asinf expf atan2f)
    foreach(fos_libm_name ${FOS_LIBM_NAMES})
        target_link_options(${CMAKE_PROJECT_NAME}.elf PRIVATE
            "-Wl,--defsym=${fos_libm_name}=__ieee754_${fos_libm_name}")
    endforeach()

    # The Nim runtime's and QuickJS's ~4,000 calls to ROM and IRAM (memcpy,
    # the soft-float helpers, free) go through veneer islands that stand
    # among their objects (components/frameos_nim/fos_veneer_island.h):
    # tools/veneer_calls.py renames each object's calls to its nearest
    # island's and writes the islands into the link order above. Before the
    # link, when the archives are built; again on every link, which renames
    # nothing twice.
    idf_build_get_property(fos_veneer_keep FOS_VENEER_KEEP)
    if(fos_veneer_keep)
        set(fos_veneer_args "")
        foreach(keep ${fos_veneer_keep})
            list(APPEND fos_veneer_args "--keep=${keep}")
        endforeach()
        # The shell, the display component and monocypher too: fos_veneers.h
        # renames the functions their source calls by name, and the calls the
        # compiler writes by itself (memset for a `= {0}`, __divdi3 for a
        # 64-bit division, the soft-float helpers for a double) have no name
        # in the source to rename. An object with IRAM code is left alone.
        foreach(fos_veneer_component frameos_nim frameos_quickjs main frameos_display monocypher)
            idf_component_get_property(fos_veneer_lib ${fos_veneer_component} COMPONENT_LIB)
            list(APPEND fos_veneer_args "--rename=$<TARGET_FILE:${fos_veneer_lib}>")
        endforeach()
        foreach(fos_veneer_component frameos_nim frameos_quickjs main frameos_display monocypher)
            idf_component_get_property(fos_veneer_lib ${fos_veneer_component} COMPONENT_LIB)
            list(APPEND fos_veneer_args "$<TARGET_FILE:${fos_veneer_lib}>")
        endforeach()
        # ESP-IDF's archives, and the toolchain's libm in a copy, call ROM and
        # IRAM through island d.
        # sections.ld, the linker script ESP-IDF wrote for this build, says
        # which of their objects have code in IRAM: those keep their calls.
        set(fos_own_libs frameos_nim frameos_quickjs main frameos_display monocypher)
        idf_build_get_property(fos_build_components BUILD_COMPONENTS)
        foreach(fos_component ${fos_build_components})
            idf_component_get_property(fos_idf_lib ${fos_component} COMPONENT_LIB)
            if(NOT TARGET ${fos_idf_lib})
                continue()
            endif()
            get_target_property(fos_idf_type ${fos_idf_lib} TYPE)
            list(FIND fos_own_libs ${fos_component} fos_own)
            if(fos_idf_type STREQUAL "STATIC_LIBRARY" AND fos_own EQUAL -1)
                list(APPEND fos_veneer_args "--idf=$<TARGET_FILE:${fos_idf_lib}>")
            endif()
        endforeach()
        foreach(fos_idf_lib mbedtls mbedcrypto mbedx509)
            if(TARGET ${fos_idf_lib})
                list(APPEND fos_veneer_args "--idf=$<TARGET_FILE:${fos_idf_lib}>")
            endif()
        endforeach()
        # The copy is named libm.a in a directory of its own given to the
        # linker with -L, which ld searches before the toolchain's for every
        # -l whatever its place: the link's own -lm takes it. The library
        # copied is the one that link would take (the no-rtti multilib).
        execute_process(
            COMMAND "${CMAKE_CXX_COMPILER}" "@${CMAKE_BINARY_DIR}/toolchain/cxxflags"
                    "@${CMAKE_BINARY_DIR}/toolchain/ldflags" -print-file-name=libm.a
            OUTPUT_VARIABLE fos_toolchain_libm OUTPUT_STRIP_TRAILING_WHITESPACE)
        if(IS_ABSOLUTE "${fos_toolchain_libm}" AND EXISTS "${fos_toolchain_libm}")
            list(APPEND fos_veneer_args "--idf-copy=${fos_toolchain_libm}=${CMAKE_BINARY_DIR}/fos_veneered/libm.a")
            target_link_options(${CMAKE_PROJECT_NAME}.elf PRIVATE "-L${CMAKE_BINARY_DIR}/fos_veneered")
        endif()
        list(APPEND fos_veneer_args "--sections-ld=${CMAKE_BINARY_DIR}/esp-idf/esp_system/ld/sections.ld")
        target_link_libraries(${CMAKE_PROJECT_NAME}.elf PRIVATE "-u fos_veneer_island_d")
        idf_component_get_property(fos_veneer_nim frameos_nim COMPONENT_LIB)
        add_custom_command(TARGET ${CMAKE_PROJECT_NAME}.elf PRE_LINK
            COMMAND "${fos_python}" "${CMAKE_CURRENT_LIST_DIR}/tools/veneer_calls.py"
                    --objcopy "${CMAKE_OBJCOPY}" --ar "${CMAKE_AR}"
                    --order-ld "${FOS_LINK_ORDER_LD}"
                    --targets "${CMAKE_CURRENT_LIST_DIR}/components/frameos_nim/fos_veneer_island.h"
                    --island-archive "$<TARGET_FILE:${fos_veneer_nim}>"
                    ${fos_veneer_args}
            VERBATIM)
    endif()
endif()

# cJSON recurses once per nested array or object and stops at
# CJSON_NESTING_LIMIT, 1000 as it ships: a few hundred `[` from a control
# plane, a scene or the device's own HTTP API overflowed the 8 to 10 KB stacks
# that parse them. The limit is the firmware's own (FOS_JSON_MAX_DEPTH,
# main/fos_json_guard.h, which asserts the two agree) for every parse in the
# image, IDF's included, so no call site can forget the scan in front of it.
# On ESP-IDF 6 cJSON is the registry's espressif/cjson, which defines the
# limit itself from CONFIG_CJSON_NESTING_LIMIT (sdkconfig.defaults.esp32s31).
if(IDF_VERSION_MAJOR LESS 6)
    idf_build_set_property(COMPILE_DEFINITIONS "CJSON_NESTING_LIMIT=32" APPEND)
endif()

# The RGB LCD driver's record in internal RAM (main/fos_rgb_panel_internal.h).
# For that one file, and an error where ESP-IDF moved it.
if(CONFIG_SOC_LCDCAM_RGB_LCD_SUPPORTED)
    idf_component_get_property(fos_lcd_dir esp_lcd COMPONENT_DIR)
    idf_component_get_property(fos_lcd_lib esp_lcd COMPONENT_LIB)
    set(fos_rgb_panel "${fos_lcd_dir}/rgb/esp_lcd_panel_rgb.c")
    if(NOT EXISTS "${fos_rgb_panel}")
        message(FATAL_ERROR "esp_lcd_panel_rgb.c is not at ${fos_rgb_panel}: see main/fos_rgb_panel_internal.h")
    endif()
    set_property(SOURCE "${fos_rgb_panel}" TARGET_DIRECTORY ${fos_lcd_lib} APPEND PROPERTY
        COMPILE_OPTIONS "-include" "${CMAKE_CURRENT_LIST_DIR}/main/fos_rgb_panel_internal.h")
endif()

# TLS 1.3 brings mbedTLS's PSA crypto into the image: fos_mbedtls_config.h
# holds it to what a TLS 1.3 client asks of it.
if(CONFIG_MBEDTLS_SSL_PROTO_TLS1_3 AND IDF_VERSION_MAJOR LESS 6)
    idf_build_set_property(COMPILE_DEFINITIONS
        "MBEDTLS_USER_CONFIG_FILE=\"${CMAKE_CURRENT_LIST_DIR}/fos_mbedtls_config.h\"" APPEND)
    # No server of the firmware's speaks 1.3, so mbedTLS's half for one stays
    # out of the image. ESP-IDF wraps its step itself since 5.5.7 (the dynamic
    # buffers), and a second wrap is a link error: what ESP-IDF's calls as the
    # real one is the glue's refusal instead (frameos_nim_glue.c "A host that
    # wants TLS 1.3"). An error where ESP-IDF moved it: the server half would
    # come back into the image without a word.
    idf_component_get_property(fos_mbedtls_dir mbedtls COMPONENT_DIR)
    file(STRINGS "${fos_mbedtls_dir}/port/dynamic/esp_ssl_srv.c" fos_tls13_server_step
        REGEX "__real_mbedtls_ssl_tls13_handshake_server_step\\(ssl\\)")
    if(NOT fos_tls13_server_step)
        message(FATAL_ERROR "esp_ssl_srv.c does not wrap mbedTLS's TLS 1.3 server step (ESP-IDF 5.5.7 does)")
    endif()
    target_compile_definitions(mbedtls PRIVATE
        "__real_mbedtls_ssl_tls13_handshake_server_step=fos_tls13_no_server_step")
endif()

# A failed assert calls __assert_func with no arguments, in everything
# compiled from source (main/fos_assert.h, which says why that is the same
# call): newlib defines the function and QuickJS has its own, so they keep
# the plain one. The bootloader is a project of its own and is not given it.
# ESP-IDF 6 renamed the libc component newlib to esp_libc (the S31's build).
idf_build_set_property(COMPILE_OPTIONS "SHELL:-include ${CMAKE_CURRENT_LIST_DIR}/main/fos_assert.h" APPEND)
if(IDF_VERSION_MAJOR GREATER_EQUAL 6)
    set(fos_libc_component esp_libc)
else()
    set(fos_libc_component newlib)
endif()
foreach(fos_plain_assert ${fos_libc_component} frameos_quickjs)
    idf_component_get_property(fos_plain_assert_lib ${fos_plain_assert} COMPONENT_LIB)
    target_compile_definitions(${fos_plain_assert_lib} PRIVATE FOS_ASSERT_PLAIN)
endforeach()

# ESP-IDF's SPI master copies from NULL when it finds no memory for a read's
# DMA buffer (main/fos_spi_null_rx.h). For that one file, and an error where
# ESP-IDF moved it: a fix that silently stops applying is a crash again.
idf_component_get_property(fos_spi_dir esp_driver_spi COMPONENT_DIR)
idf_component_get_property(fos_spi_lib esp_driver_spi COMPONENT_LIB)
set(fos_spi_master "${fos_spi_dir}/src/gpspi/spi_master.c")
if(NOT EXISTS "${fos_spi_master}")
    message(FATAL_ERROR "spi_master.c is not at ${fos_spi_master}: see main/fos_spi_null_rx.h")
endif()
set_property(SOURCE "${fos_spi_master}" TARGET_DIRECTORY ${fos_spi_lib} APPEND PROPERTY
    COMPILE_OPTIONS "-include" "${CMAKE_CURRENT_LIST_DIR}/main/fos_spi_null_rx.h")
