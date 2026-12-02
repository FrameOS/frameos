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

FOS_VENEER_ISLAND_TARGETS(FOS_VENEER_ISLAND_ASM)

#endif
