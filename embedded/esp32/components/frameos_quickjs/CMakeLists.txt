# QuickJS (bellard.org, vendored at frameos/quickjs) as an IDF component.
#
# Compiles the engine only — quickjs-libc (std/os modules, POSIX worker
# threads, pipes) stays out; scenes get their API surface from the Nim
# js_runtime bridge instead. fos_qjs_glue.c provides fos_js_new_runtime():
# a runtime whose heap lives in PSRAM and whose stack limit fits the render
# task.
set(QUICKJS_DIR "${CMAKE_CURRENT_LIST_DIR}/../../../../frameos/quickjs")
get_filename_component(QUICKJS_DIR "${QUICKJS_DIR}" ABSOLUTE)
get_filename_component(QUICKJS_PARENT "${QUICKJS_DIR}/.." ABSOLUTE)

if(NOT EXISTS "${QUICKJS_DIR}/quickjs.c")
    message(FATAL_ERROR "frameos_quickjs: vendored QuickJS not found at ${QUICKJS_DIR} (run `nimble build_quickjs` in frameos/)")
endif()

file(STRINGS "${QUICKJS_DIR}/VERSION" QUICKJS_VERSION LIMIT_COUNT 1)

# The quickts this checkout pins. A quickjs/ left from before a pin change
# fails deep inside quickjs.c, or worse, builds the old engine without a word.
file(STRINGS "${QUICKJS_PARENT}/frameos.nimble" QUICKJS_PIN_LINE REGEX "QuickjsVersion *= *\"" LIMIT_COUNT 1)
string(REGEX REPLACE ".*QuickjsVersion *= *\"([^\"]+)\".*" "\\1" QUICKJS_PIN "${QUICKJS_PIN_LINE}")
if(NOT QUICKJS_PIN_LINE)
    message(FATAL_ERROR "frameos_quickjs: no QuickjsVersion in ${QUICKJS_PARENT}/frameos.nimble")
elseif(NOT QUICKJS_VERSION STREQUAL QUICKJS_PIN)
    message(FATAL_ERROR "frameos_quickjs: ${QUICKJS_DIR} holds QuickJS ${QUICKJS_VERSION}, frameos.nimble pins ${QUICKJS_PIN}: remove it and run `nimble build_quickjs` in frameos/")
endif()

# The interpreter loop, the small-block allocator and the cycle collector at
# -O2, the rest of quickjs.c at the image's -Os, for +8 KB of flash. On the
# SenseCAP Indicator (2026-11-13): 100k iterations of an integer loop 244 to
# 184 ms, 10k small objects made 309 to 218 ms, a method call 8.4 to 6.7 us,
# a typed array's loops 14-16% faster. All of quickjs.c at -O2 was +166 KB
# for a few percent more; -O1 +98 KB. quickjs.c is vendored as quickts
# releases it, so the attributes go into a copy made here, and a signature
# this does not find fails the build (a quickts bump that renamed one would
# otherwise lose the speed without a word).
file(READ "${QUICKJS_DIR}/quickjs.c" FOS_QJS_SOURCE)
set(FOS_QJS_HOT
    "static JSValue JS_CallInternal(JSContext *caller_ctx, JSValueConst func_obj,"
    "static void *__js_malloc(JSMallocContext *s, size_t size)"
    "static void __js_free(JSMallocContext *s, void *ptr)"
    "static void gc_decref(JSRuntime *rt)"
    "static void gc_scan(JSRuntime *rt)"
    "static void gc_free_cycles(JSRuntime *rt)")
foreach(signature IN LISTS FOS_QJS_HOT)
    string(FIND "${FOS_QJS_SOURCE}" "${signature}" found)
    if(found EQUAL -1)
        message(FATAL_ERROR "frameos_quickjs: \"${signature}\" is not in ${QUICKJS_DIR}/quickjs.c: update FOS_QJS_HOT")
    endif()
    string(REPLACE "${signature}" "__attribute__((optimize(\"O2\"))) ${signature}" FOS_QJS_SOURCE "${FOS_QJS_SOURCE}")
endforeach()

# JS_ReadObject reads one kind of input on a frame: the image's own bytecode
# (tools/prelude_bytecode.nim: the two preludes and the graph interpreter's
# files, global scripts compiled and serialized at build time, and the system
# apps' modules,
# docs/system-apps.md; nothing else calls it, and JS_WriteObject is not in the
# image). A compiled script or module is a function's bytecode and the
# constants the compiler pools: strings, numbers, BigInts, template arrays,
# nested functions. An object, a typed array, a
# buffer, a Date, a boxed value or an object reference never is, so those
# tags are refused as an unknown tag already is ("invalid tag") and their
# readers leave the image (-1,824 B). The three blobs of 2026-11-24 hold
# function and string tags only, and tools/prelude_bytecode.nim walks every
# blob it writes (checkFirmwareReads): a QuickJS that pools anything else
# fails the build, not a frame's first scene.
set(FOS_QJS_READ_SWITCH "    switch(tag) {\n    case BC_TAG_NULL:")
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_READ_SWITCH}" found)
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_READ_SWITCH}" found_last REVERSE)
if(found EQUAL -1 OR NOT found EQUAL found_last)
    message(FATAL_ERROR "frameos_quickjs: JS_ReadObjectRec's switch is not once in ${QUICKJS_DIR}/quickjs.c: update FOS_QJS_READ_SWITCH")
endif()
string(REPLACE "${FOS_QJS_READ_SWITCH}"
    "    /* FrameOS: only the image's own bytecode is read (components/frameos_quickjs/CMakeLists.txt) */
    if (tag == BC_TAG_OBJECT ||
        tag == BC_TAG_TYPED_ARRAY || tag == BC_TAG_ARRAY_BUFFER ||
        tag == BC_TAG_SHARED_ARRAY_BUFFER || tag == BC_TAG_DATE ||
        tag == BC_TAG_OBJECT_VALUE || tag == BC_TAG_OBJECT_REFERENCE)
        goto invalid_tag;
${FOS_QJS_READ_SWITCH}"
    FOS_QJS_SOURCE "${FOS_QJS_SOURCE}")

# quickjs.c's asserts print and abort as newlib's silent ones do, from a call
# that takes no arguments (fos_qjs_assert.h), after its last own header.
set(FOS_QJS_LAST_INCLUDE "#include \"dtoa.h\"\n")
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_LAST_INCLUDE}" found)
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_LAST_INCLUDE}" found_last REVERSE)
if(found EQUAL -1 OR NOT found EQUAL found_last)
    message(FATAL_ERROR "frameos_quickjs: #include \"dtoa.h\" is not once in ${QUICKJS_DIR}/quickjs.c: update FOS_QJS_LAST_INCLUDE")
endif()
string(REPLACE "${FOS_QJS_LAST_INCLUDE}"
    "${FOS_QJS_LAST_INCLUDE}#include \"${CMAKE_CURRENT_LIST_DIR}/fos_qjs_assert.h\"\n"
    FOS_QJS_SOURCE "${FOS_QJS_SOURCE}")

# The collection threshold, read: QuickJS has the setter alone, and a compile
# that put a runtime's collections off must not leave the threshold lower
# than it found it (burrito.nim holdCollections, declared in fos_qjs_glue.h).
set(FOS_QJS_GC_SETTER "void JS_SetGCThreshold(JSRuntime *rt, size_t gc_threshold)\n{")
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_GC_SETTER}" found)
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_GC_SETTER}" found_last REVERSE)
if(found EQUAL -1 OR NOT found EQUAL found_last)
    message(FATAL_ERROR "frameos_quickjs: JS_SetGCThreshold is not once in ${QUICKJS_DIR}/quickjs.c: update FOS_QJS_GC_SETTER")
endif()
string(REPLACE "${FOS_QJS_GC_SETTER}"
    "size_t fos_js_gc_threshold(JSRuntime *rt)\n{\n    return rt->malloc_gc_threshold;\n}\n\n${FOS_QJS_GC_SETTER}"
    FOS_QJS_SOURCE "${FOS_QJS_SOURCE}")

# A context whose second allocation is refused was freed while the collector
# still had it in its list (JS_NewContextRaw adds it there first), and the
# next collection walked freed memory: on a board with no room left for a
# scene's JavaScript, where it should have said so. Out of the list first,
# as JS_FreeContext does. (To go once the quickts pinned here has it.)
set(FOS_QJS_RAW_CONTEXT "    if (!ctx->class_proto) {\n        js_free_rt(rt, ctx);")
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_RAW_CONTEXT}" found)
string(FIND "${FOS_QJS_SOURCE}" "${FOS_QJS_RAW_CONTEXT}" found_last REVERSE)
if(found EQUAL -1 OR NOT found EQUAL found_last)
    message(FATAL_ERROR "frameos_quickjs: JS_NewContextRaw's refused class_proto is not once in ${QUICKJS_DIR}/quickjs.c: update FOS_QJS_RAW_CONTEXT")
endif()
string(REPLACE "${FOS_QJS_RAW_CONTEXT}"
    "    if (!ctx->class_proto) {\n        remove_gc_object(&ctx->header);\n        js_free_rt(rt, ctx);"
    FOS_QJS_SOURCE "${FOS_QJS_SOURCE}")
set(FOS_QJS_HOT_SOURCE "${CMAKE_CURRENT_BINARY_DIR}/quickjs_hot.c")
file(WRITE "${FOS_QJS_HOT_SOURCE}.new" "${FOS_QJS_SOURCE}")
execute_process(COMMAND ${CMAKE_COMMAND} -E copy_if_different "${FOS_QJS_HOT_SOURCE}.new" "${FOS_QJS_HOT_SOURCE}")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${QUICKJS_DIR}/quickjs.c")

idf_component_register(
    SRCS
        "${FOS_QJS_HOT_SOURCE}"
        "${QUICKJS_DIR}/dtoa.c"
        "${QUICKJS_DIR}/libregexp.c"
        "${QUICKJS_DIR}/libunicode.c"
        "${QUICKJS_DIR}/cutils.c"
        "fos_qjs_glue.c"
        "fos_unicode_case.c"
    # QUICKJS_PARENT lets Nim-generated C (and the glue) include
    # "quickjs/quickjs.h" with the same path it uses on Linux.
    INCLUDE_DIRS "include" "${QUICKJS_PARENT}"
    PRIV_INCLUDE_DIRS "${QUICKJS_DIR}"
    PRIV_REQUIRES heap
)

target_compile_definitions(${COMPONENT_LIB} PRIVATE
    _GNU_SOURCE
    CONFIG_VERSION="${QUICKJS_VERSION}"
    # QuickJS carves its small blocks out of arenas, one list per size class
    # (31 of them), so an interpreter's heap is its objects plus the empty
    # part of an arena per class in use: the SenseCAP kitchen sink's ~156 KB
    # of objects sat in 268 KB with 4 KB arenas. 1 KB leaves a quarter of
    # that empty. (newlib's missing tm_gmtoff and malloc_usable_size are
    # quickts's own business since 2026-06-04-quickts.2.)
    JS_MALLOC_ARENA_SIZE=1024)

# Same semantics the upstream Makefile builds with; QuickJS C is not
# warning-clean under the IDF's default -Werror set. Xtensa newlib types
# int32_t as long, and quickjs.c mixes int*/int32_t* (same width) — GCC 14
# treats that as an error unless downgraded.
target_compile_options(${COMPONENT_LIB} PRIVATE
    -funsigned-char -fwrapv -fno-strict-aliasing -fno-lto -w
    -Wno-error=incompatible-pointer-types)

# The image is built without the assembler's branch-target alignment (the
# project's CMakeLists.txt); the file with the interpreter loop keeps it.
if(CONFIG_IDF_TARGET_ARCH_XTENSA)
    set_source_files_properties("${FOS_QJS_HOT_SOURCE}" PROPERTIES COMPILE_OPTIONS "-mtarget-align")
endif()

# Nim's unicode.toUpper / toLower (Rune) go through fos_unicode_case.c, onto
# QuickJS's case tables: std/unicode's own (~11 KB) are never linked.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=nuctoUpper" "-Wl,--wrap=nuctoLower")
