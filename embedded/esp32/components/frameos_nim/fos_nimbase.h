/*
 * What the firmware adds to Nim's nimbase.h, the header every file of
 * generated C includes first. build_nim.sh copies the compiler's nimbase.h
 * into nimcache/ and ends it with an include of this one, so the two macros
 * below are in force for all of the generated C and for nothing else. The C
 * itself is as Nim wrote it (docs/esp32-image-size.md, "The error flag a
 * word, and zeroes the compiler can see").
 */
#pragma once

/*
 * The check after a call that can raise, `if (NIM_UNLIKELY(*nimErr_)) goto`,
 * is the only use the generated C has of NIM_UNLIKELY: a module with Nim's
 * `unlikely` in it (std/deques) would hand the macro a comparison, which has
 * no address, and build_nim.sh stops the build on one. The flag is a 32-bit word (src/embedded/patched_excpt.nim)
 * behind the NIM_BOOL* the compiler declares, and a word is loaded by a
 * two-byte instruction where a byte takes three on Xtensa and four on RISC-V.
 */
#if !defined(__BYTE_ORDER__) || __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "fos_nimbase.h: the error flag's low byte has to be its first"
#endif
#undef NIM_UNLIKELY
#define NIM_UNLIKELY(flag) __builtin_expect(*(const NU32 *)&(flag), 0)

/*
 * Nim zeroes a variable it cannot prove is written first with
 * `nimZeroMem((void*)(&T1_), sizeof(T))`, an inline proc over memset that GCC
 * at -Os leaves as a call: ten bytes to clear one pixel, and the compiler
 * cannot see that what is zeroed is overwritten on the next line. A size known
 * when compiling goes to memset itself, so a dead zeroing is dropped and a
 * short one is stores. Four bytes at a time up to 16, because at -Os GCC turns
 * a memset of more than a few words into a call again.
 *
 * N_INLINE puts the name in parentheses so that Nim's own definition of
 * nimZeroMem, which a size known only at run time still calls, is not taken
 * for a use of the macro.
 */
#undef N_INLINE
#define N_INLINE(rettype, name) inline rettype(name)

static inline __attribute__((always_inline)) void fos_nim_zero_words(void *p, unsigned size)
{
    char *at = (char *)p;
    if (size >= 4) __builtin_memset(at, 0, 4);
    if (size >= 8) __builtin_memset(at + 4, 0, 4);
    if (size >= 12) __builtin_memset(at + 8, 0, 4);
    if (size >= 16) __builtin_memset(at + 12, 0, 4);
}

#define nimZeroMem(p, size)                                                   \
    do {                                                                      \
        if (!__builtin_constant_p(size))                                      \
            (nimZeroMem)((p), (size));                                        \
        else if ((size) <= 16 && ((size) & 3) == 0)                           \
            fos_nim_zero_words((p), (size));                                  \
        else                                                                  \
            __builtin_memset((p), 0, (size));                                 \
    } while (0)

/*
 * A string or a seq let go (tools/call_nim_frees.py, fos_nim_free.c): the
 * test for nil and for a literal, and the free, as one call.
 */
void fosNimFree(void *payload);
void fosNimFreeAligned(void *payload, NI align);

/*
 * A failed index, range or field check raises its Defect without the values
 * that failed. Nim writes `raiseIndexError2(i, n)`, `raiseRangeErrorI(i, a,
 * b)` (three 64-bit numbers: six registers) and `raiseFieldErrorStr(message,
 * reprDiscriminant(...))` at each of the image's 3,000 checks, so that the
 * message can say "index 7 not in 0 .. 3". Loading those arguments is code at
 * every check, and two checks in one proc that differ only in them cannot
 * share their raise. The procs below (src/embedded/patched_excpt.nim) raise
 * the same Defect at the same place with a message that says which check
 * failed. 12.9 KB of the image (docs/esp32-image-size.md).
 *
 * N_NOINLINE puts the name in parentheses, as N_INLINE does above, so that
 * Nim's own declarations and definitions of the raisers are not taken for
 * uses of the macros. build_nim.sh checks the compiler still writes the
 * raisers under these names.
 */
#undef N_NOINLINE
#define N_NOINLINE(rettype, name) rettype __attribute__((__noinline__)) (name)
N_LIB_PRIVATE N_NOINLINE(void, fosIndexDefect)(void);
N_LIB_PRIVATE N_NOINLINE(void, fosRangeDefect)(void);
N_LIB_PRIVATE N_NOINLINE(void, fosFieldDefect)(void);
#define raiseIndexError2(i, n) fosIndexDefect()
#define raiseIndexError4(l1, h1, h2) fosIndexDefect()
#define raiseRangeErrorI(i, a, b) fosRangeDefect()
#define raiseRangeErrorU(i, a, b) fosRangeDefect()
#define raiseFieldErrorStr(f, discVal) fosFieldDefect()
