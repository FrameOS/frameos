/*
 * fos_exif.c on bytes nobody checked: whole EXIF blocks made every way,
 * right and wrong, then cut and changed, each read from an allocation of
 * exactly its size, where AddressSanitizer sees a read one byte past the
 * end. There is no second reader to compare with. What is held:
 *
 *   - every text found lies inside the block, is 1 to 1024 bytes, has no NUL
 *     in it and no white space at either end;
 *   - every number is one the format can say: an orientation of 1 to 8, an
 *     ISO within 31 bits, an exposure of two numbers that are not 0, an
 *     aperture, a focal length and degrees that are finite;
 *   - no field is found twice;
 *   - the same bytes with other bytes before and after them give the same
 *     answer, so nothing outside the block was read into it.
 *
 *   cc -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=all -I.. \
 *      ../fos_exif.c fuzz_fos_exif.c -lm -o fuzz_fos_exif
 *   ./fuzz_fos_exif [rounds [seed [round]]]
 *
 * backend/app/tasks/tests/test_fos_exif_fuzz.py builds it so and runs it
 * for a few seconds on every pull request. After a change to the reader, run
 * it for longer by hand, with other seeds. A round is made from the seed and
 * its number alone: the third argument runs that one round again.
 *
 * What the fields SAY is held by utils/tests/test_exif.nim. This holds that
 * the reader stays inside what it was given.
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fos_exif.h"

#define SCAN_BYTES (256 * 1024)
#define COUNT(list) ((uint32_t)(sizeof(list) / sizeof((list)[0])))
#define PICK(list) ((list)[upto(COUNT(list) - 1)])

static const char *const k_names[FOS_EXIF_KEYS] = {
    "make", "model", "artist", "copyright", "dateTimeOriginal", "lensModel", "orientation",
    "iso",  "exposureTime", "fNumber", "focalLength", "gpsLatitude", "gpsLongitude",
};

/* ---------------------------------------------------------------- random */

static uint64_t s_random;

static uint64_t next(void)
{
    uint64_t z = (s_random += 0x9E3779B97F4A7C15ull);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
}

/* 0 to `most`, both among them. */
static uint32_t upto(uint32_t most)
{
    return (uint32_t)(next() % ((uint64_t)most + 1));
}

static int chance(uint32_t percent)
{
    return upto(99) < percent;
}

/* ----------------------------------------------------------------- bytes */

typedef struct {
    uint8_t *at;
    uint32_t len, room;
} bytes_t;

static void put(bytes_t *b, const void *from, uint32_t n)
{
    if (n > b->room - b->len) n = b->room - b->len;
    if (n) memcpy(b->at + b->len, from, n);
    b->len += n;
}

static void put8(bytes_t *b, uint32_t value)
{
    if (b->len < b->room) b->at[b->len++] = (uint8_t)value;
}

static void write16(uint8_t *to, uint32_t value, int big)
{
    to[big ? 0 : 1] = (uint8_t)(value >> 8);
    to[big ? 1 : 0] = (uint8_t)value;
}

static void write32(uint8_t *to, uint32_t value, int big)
{
    for (int i = 0; i < 4; i++) to[big ? i : 3 - i] = (uint8_t)(value >> (24 - 8 * i));
}

static void put16(bytes_t *b, uint32_t value, int big)
{
    uint8_t two[2];
    write16(two, value, big);
    put(b, two, 2);
}

static void put32(bytes_t *b, uint32_t value, int big)
{
    uint8_t four[4];
    write32(four, value, big);
    put(b, four, 4);
}

static void zeros(bytes_t *b, uint32_t n)
{
    if (n > b->room - b->len) n = b->room - b->len;
    memset(b->at + b->len, 0, n);
    b->len += n;
}

/* ------------------------------------------------- what is being read now */

static uint64_t s_seed = 1;
static char s_where[96];
static const uint8_t *s_block;
static uint32_t s_block_len;

static void where(void)
{
    printf("seed %llu, %s\n", (unsigned long long)s_seed, s_where);
    printf("the block, %u bytes:", (unsigned)s_block_len);
    for (uint32_t i = 0; i < s_block_len && i < 800; i++) printf("%s%02X", i % 40 ? "" : "\n  ", s_block[i]);
    printf("%s\n", s_block_len > 800 ? " ..." : "");
    fflush(stdout);
}

static void fail(const char *what)
{
    printf("FAILED: %s\n", what);
    where();
    exit(1);
}

#if defined(__SANITIZE_ADDRESS__)
#define FUZZ_ASAN 1
#elif defined(__has_feature)
#if __has_feature(address_sanitizer)
#define FUZZ_ASAN 1
#endif
#endif
#ifdef FUZZ_ASAN
/* The sanitizer's report says where in the reader. This says which block. */
void __sanitizer_set_death_callback(void (*callback)(void));
#endif

/* ---------------------------------------------------------------- blocks */

static const uint16_t k_tags0[] = {0x010F, 0x0110, 0x0112, 0x013B, 0x8298, 0x8769, 0x8825};
static const uint16_t k_tags_exif[] = {0x829A, 0x829D, 0x8827, 0x9003, 0x920A, 0xA434};
static const uint16_t k_tags_gps[] = {1, 2, 3, 4};
/* Counts and offsets at both ends of 16, 31 and 32 bits, and where a count
 * times a type's size wraps. */
static const uint32_t k_edge_counts[] = {
    0,     1,          2,          3,          4,          5,          6,          7,          8,          9,    1023, 1024,
    1025,  4096,       65535,      65536,      0x7fffffff, 0x80000000, 0xffffffff, 0x20000000, 0x40000000,
    0x1fffffff, 0x3fffffff,
};
static const uint32_t k_edge32[] = {
    0, 1, 2, 7, 8, 9, 255, 256, 65535, 65536, 0x7ffffffe, 0x7fffffff, 0x80000000, 0x80000001, 0xfffffffe, 0xffffffff,
};

#define WORD(text) {text, sizeof(text) - 1}
static const struct {
    const char *at;
    uint32_t len;
} k_words[] = {
    WORD("Canon"), WORD("EOS R5"), WORD("  padded \t"), WORD("S"), WORD("W"), WORD("N"), WORD("E"), WORD(" S "),
    WORD("S\0x"), WORD("s"), WORD("SW"), WORD(""), WORD(" "), WORD("\0"), WORD("2026:12:30 10:11:12"),
    WORD("RF35mm F1.8 MACRO IS STM"), WORD("\xC3\xA9" "t\xC3\xA9"), WORD("a\nb"),
    WORD("\t\n\v\f\r x \r\f\v\n\t"),
};

/* A text: long (to the 1024 bytes that are read, and past them), any bytes,
 * or a word, with its NUL or without. */
static void any_text(bytes_t *b)
{
    static const uint16_t lengths[] = {1000, 1023, 1024, 1025, 1100, 3000};
    static const char blanks[] = " \t\n\v\f\r";
    uint32_t start = b->len, n, i;
    switch (upto(5)) {
    case 0:
        n = PICK(lengths);
        for (i = 0; i < n; i++) {
            /* Letters and marks, eight from each number. */
            static uint64_t bits;
            if (i % 8 == 0) bits = next();
            put8(b, 33 + (bits >> (i % 8 * 8) & 0xff) % 91);
        }
        n = b->len - start;
        if (n && upto(1) == 0) b->at[start + upto(n - 1)] = 0;
        if (upto(2) == 0)
            for (i = upto(20); i-- > 0;)
                if (i < n) b->at[start + i] = (uint8_t)blanks[upto(5)];
        if (upto(2) == 0)
            for (i = upto(20); i-- > 0;)
                if (i < n) b->at[start + n - 1 - i] = (uint8_t)blanks[upto(5)];
        break;
    case 1:
        for (n = upto(40); n-- > 0;) put8(b, upto(255));
        break;
    default:
        i = upto(COUNT(k_words) - 1);
        put(b, k_words[i].at, k_words[i].len);
        if (upto(1) == 0) put8(b, 0);
    }
}

/* A directory being made: its entries, and the values that stand behind an
 * offset, which are placed once every directory's size is known. */
typedef struct {
    uint8_t entry[24][12];
    uint32_t entries;
    struct {
        uint32_t index, at, len;
    } late[24];
    uint32_t lates;
} ifd_t;

static uint8_t s_values_bytes[128 * 1024];
static bytes_t s_values = {s_values_bytes, 0, sizeof(s_values_bytes)};

/* One entry for `tag`: of the type it is read as or of any, its value in its
 * own four bytes or behind an offset, its count right or one of many wrong. */
static void entry(ifd_t *ifd, uint32_t tag, int big, uint32_t wild)
{
    static const uint16_t texts[] = {0x010F, 0x0110, 0x013B, 0x8298, 0x9003, 0xA434, 1, 3};
    static const uint16_t wholes[] = {0x0112, 0x8827, 0x8769, 0x8825};
    static uint8_t value_bytes[3200];
    bytes_t value = {value_bytes, 0, sizeof(value_bytes)};
    uint8_t *e = ifd->entry[ifd->entries];
    uint32_t type = 5, count, n, i;
    for (i = 0; i < COUNT(texts); i++)
        if (tag == texts[i]) type = 2;
    for (i = 0; i < COUNT(wholes); i++)
        if (tag == wholes[i]) type = 3 + upto(1);
    if (chance(wild)) type = upto(14);
    switch (type) {
    case 1:
    case 2:
    case 6:
    case 7:
        any_text(&value);
        count = value.len;
        break;
    case 3:
    case 8: {
        static const uint8_t counts[] = {1, 1, 1, 2, 3};
        static const uint16_t shorts[] = {0, 1, 3, 6, 8, 9, 100, 400, 12800, 65535};
        count = PICK(counts);
        for (i = 0; i < count; i++) {
            n = upto(COUNT(shorts));
            put16(&value, n == COUNT(shorts) ? upto(65535) : shorts[n], big);
        }
        break;
    }
    case 4:
    case 9:
    case 11: {
        static const uint8_t counts[] = {1, 1, 1, 2};
        count = PICK(counts);
        for (i = 0; i < count; i++) put32(&value, upto(2) == 0 ? PICK(k_edge32) : upto(70000), big);
        break;
    }
    default: {
        static const uint8_t counts[] = {1, 1, 3, 3, 3, 2, 4};
        count = PICK(counts);
        for (i = 0; i < count * 2; i++) {
            switch (upto(5)) {
            case 0: n = PICK(k_edge32); break;
            case 1: n = 0; break;
            case 2: n = upto(100); break;
            case 3: n = upto(100000); break;
            default: n = (uint32_t)next();
            }
            put32(&value, n, big);
        }
    }
    }
    if (chance(wild)) {
        count = PICK(k_edge_counts);
    } else if (chance(wild)) {
        count += upto(4);
        count = count > 2 ? count - 2 : 0;
    }
    write16(e, tag, big);
    write16(e + 2, type, big);
    write32(e + 4, count, big);
    if (value.len <= 4 && !chance(wild / 2)) {
        for (i = 0; i < 4; i++) e[8 + i] = i < value.len ? value_bytes[i] : upto(3) == 0 ? (uint8_t)upto(255) : 0;
    } else {
        ifd->late[ifd->lates].index = ifd->entries;
        ifd->late[ifd->lates].at = s_values.len;
        put(&s_values, value_bytes, value.len);
        ifd->late[ifd->lates].len = s_values.len - ifd->late[ifd->lates].at;
        ifd->lates++;
        write32(e + 8, 0, big);
    }
    ifd->entries++;
}

static void directory(bytes_t *out, uint8_t entries[][12], uint32_t n, int big, uint32_t wild)
{
    uint32_t said = n;
    if (chance(wild)) {
        const uint32_t others[] = {0, 1, n + 1, n + 5, 511, 512, 513, 2000, 65535, n ? n - 1 : 0};
        said = PICK(others);
    }
    put16(out, said, big);
    put(out, entries, n * 12);
    zeros(out, 4);
}

/* A TIFF block: its header, the three directories and their values, laid out
 * as a camera does, or with any of it wrong (`wild` in a hundred). */
static void tiff(bytes_t *out, uint32_t wild)
{
    static const uint8_t sizes[] = {0, 1, 2, 3, 5, 7, 9, 12};
    static ifd_t dirs[3];
    static uint8_t first_dir[24][12];
    static uint8_t behind_bytes[160 * 1024];
    bytes_t behind = {behind_bytes, 0, sizeof(behind_bytes)};
    const uint32_t base = out->len; /* every offset is from here */
    const int big = upto(1) == 0;
    uint32_t has[3], where[3], at, values_at, first, slots, d, i, n, n0;

    put8(out, big ? 'M' : 'I');
    put8(out, big ? 'M' : 'I');
    if (chance(wild / 4) && out->len - base == 2) out->at[base + upto(1)] = (uint8_t) "IMXm"[upto(4)];
    put16(out, chance(wild / 4) ? upto(65535) : 42, big);

    has[0] = 1;
    has[1] = upto(4) != 0;
    has[2] = upto(3) != 0;
    s_values.len = 0;
    for (d = 0; d < 3; d++) {
        dirs[d].entries = dirs[d].lates = 0;
        if (!has[d]) continue;
        n = PICK(sizes);
        for (i = 0; i < n; i++) {
            uint32_t tag = d == 0 ? PICK(k_tags0) : d == 1 ? PICK(k_tags_exif) : PICK(k_tags_gps);
            if (chance(wild)) {
                switch (upto(5)) {
                case 0: tag = PICK(k_tags0); break;
                case 1: tag = PICK(k_tags_exif); break;
                case 2: tag = PICK(k_tags_gps); break;
                case 3: tag = upto(65535); break;
                case 4: tag = 0; break;
                default: tag = 5;
                }
            }
            if (d == 0 && (tag == 0x8769 || tag == 0x8825)) continue; /* the pointers come below */
            entry(&dirs[d], tag, big, wild);
        }
    }

    /* The first directory at 8, or wherever; then the others; then the values. */
    first = 8;
    if (chance(wild / 3)) {
        static const uint32_t others[] = {0, 1, 4, 7, 8, 9, 0xffffffff, 0x80000000, 65535, 65536};
        first = PICK(others);
    }
    put32(out, first, big);
    if (chance(wild / 5)) zeros(out, upto(9));
    slots = has[1] + has[2] + (chance(wild) ? upto(2) : 0);
    where[0] = out->len - base;
    at = where[0] + 2 + (dirs[0].entries + slots) * 12 + 4;
    for (d = 1; d < 3; d++) {
        where[d] = at;
        if (has[d]) at += 2 + dirs[d].entries * 12 + 4;
    }
    values_at = at;
    for (d = 0; d < 3; d++) {
        for (i = 0; i < dirs[d].lates; i++) {
            uint32_t to = values_at + behind.len;
            if (chance(wild)) {
                switch (upto(5)) {
                case 0: to = PICK(k_edge32); break;
                case 1: to = upto(values_at + 2000); break;
                case 2: to += upto(8); break;
                case 3: n = upto(8); to = to > n ? to - n : 0; break;
                default: to = values_at + 5000 + upto(70000);
                }
            }
            write32(dirs[d].entry[dirs[d].late[i].index] + 8, to, big);
            put(&behind, s_values_bytes + dirs[d].late[i].at, dirs[d].late[i].len);
            if (upto(3) == 0) put8(&behind, upto(255));
        }
    }

    /* The first directory with its pointers at the other two, anywhere among
     * its entries, and now and then one too many. */
    n0 = dirs[0].entries;
    memcpy(first_dir, dirs[0].entry, n0 * 12);
    for (d = 1; d < 3; d++) {
        uint32_t extra = has[d];
        if (d == 2 && slots > has[1] + has[2]) extra += slots - (has[1] + has[2]);
        while (extra--) {
            uint8_t e[12];
            const int wide = upto(1) == 0;
            uint32_t to = where[d], place = upto(n0);
            write16(e, d == 1 ? 0x8769 : 0x8825, big);
            write16(e + 2, chance(wild) ? upto(13) : wide ? 4 : 3, big);
            write32(e + 4, chance(wild) ? PICK(k_edge_counts) : 1, big);
            if (chance(wild)) {
                const uint32_t others[] = {0, 8, where[0], where[1], where[2], 65535, 0xffffffff, upto(70000), to + 1, to + 2};
                to = PICK(others);
            }
            if (wide) {
                write32(e + 8, to, big);
            } else {
                write16(e + 8, to & 0xffff, big);
                e[10] = e[11] = 0;
            }
            memmove(first_dir[place + 1], first_dir[place], (n0 - place) * 12);
            memcpy(first_dir[place], e, 12);
            n0++;
        }
    }
    directory(out, first_dir, n0, big, wild);
    for (d = 1; d < 3; d++)
        if (has[d]) directory(out, dirs[d].entry, dirs[d].entries, big, wild);
    put(out, behind_bytes, behind.len);
}

/* A JPEG's segment: its marker, the length it says, its body. */
static void segment(bytes_t *out, uint32_t marker, const void *body, uint32_t len, int32_t said)
{
    put8(out, 0xFF);
    put8(out, marker);
    put16(out, said >= 0 ? (uint32_t)said : len + 2, 1);
    put(out, body, len);
}

/* The start of a JPEG: what stands before the EXIF (other segments, fill
 * bytes, markers that have no length), the EXIF segment, the picture's start. */
static void jpeg(bytes_t *out, uint32_t wild)
{
    static const uint8_t before[] = {0, 0, 1, 2, 4};
    static uint8_t body_bytes[65533];
    bytes_t body = {body_bytes, 0, sizeof(body_bytes)};
    uint32_t i, n;
    int32_t said = -1;

    put8(out, 0xFF);
    put8(out, 0xD8);
    if (chance(wild / 4)) out->at[upto(1)] = (uint8_t)upto(255);
    for (i = PICK(before); i-- > 0;) {
        body.len = 0;
        switch (upto(6)) {
        case 0:
            put(&body, "JFIF", 5);
            zeros(&body, upto(20));
            segment(out, 0xE0, body_bytes, body.len, -1);
            break;
        case 1:
            for (n = upto(6); n-- > 0;) put8(out, 0xFF);
            break;
        case 2: {
            static const uint8_t bare[] = {0x01, 0xD0, 0xD3, 0xD7, 0xD8};
            put8(out, 0xFF);
            put8(out, PICK(bare));
            break;
        }
        case 3: {
            static const char xmp[] = "http://ns.adobe.com/xap/1.0/\0<x/>";
            segment(out, 0xE1, xmp, sizeof(xmp) - 1, -1);
            break;
        }
        case 4: {
            static const uint8_t markers[] = {0xDB, 0xC0, 0xC4, 0xFE, 0xE2, 0xED};
            static const uint16_t lengths[] = {0, 1, 5, 64, 300, 5000, 65533};
            zeros(&body, PICK(lengths));
            segment(out, PICK(markers), body_bytes, body.len, -1);
            break;
        }
        case 5:
            if (chance(wild)) {
                static const uint8_t ends[] = {0xDA, 0xD9, 0x00, 0x02};
                put8(out, 0xFF);
                put8(out, PICK(ends));
            }
            break;
        default:
            if (chance(wild)) {
                static const int32_t lies[] = {0, 1, 2, 3, 65535};
                segment(out, 0xE0, "xx", 2, PICK(lies));
            }
        }
    }
    body.len = 0;
    put(&body, "Exif\0", 6);
    if (chance(wild / 4)) body_bytes[upto(5)] = (uint8_t)upto(255);
    tiff(&body, wild);
    if (chance(wild)) {
        const int32_t len = (int32_t)body.len, less = len - (int32_t)upto(60);
        const int32_t lies[] = {0,   1,       2,       3,         8,     9,    10, 15, 16, 17, len, len + 1,
                                len + 3, len + 100, 65535, less > 0 ? less : 0};
        said = PICK(lies);
    }
    if (chance(wild / 4)) {
        static const uint8_t others[] = {0xE0, 0xE2, 0xDA};
        segment(out, PICK(others), body_bytes, body.len, said);
    } else {
        segment(out, 0xE1, body_bytes, body.len, said);
    }
    if (upto(2) == 0) {
        put8(out, 0xFF);
        put8(out, 0xDA);
        zeros(out, upto(40));
    }
}

static void mutate(bytes_t *b)
{
    static const uint8_t times[] = {1, 1, 2, 3, 8};
    static const uint8_t values[] = {0x00, 0xFF, 0x01, 0x7F, 0x80};
    if (!b->len) return;
    for (uint32_t i = PICK(times); i-- > 0;) {
        uint8_t *p = b->at + upto(b->len - 1);
        switch (upto(4)) {
        case 0: *p = (uint8_t)upto(255); break;
        case 1: *p ^= (uint8_t)(1u << upto(7)); break;
        case 2: *p = PICK(values); break;
        case 3:
            if (p + 1 < b->at + b->len) {
                uint8_t other = p[1];
                p[1] = *p;
                *p = other;
            }
            break;
        default: *p = (uint8_t)(*p + (upto(1) ? 1 : 255));
        }
    }
}

/* ---------------------------------------------------------------- checks */

static uint64_t s_read, s_with_fields, s_fields, s_found[FOS_EXIF_KEYS];

static int blank(uint8_t c)
{
    return c == ' ' || (c >= 9 && c <= 13);
}

/* What was found says nothing the block does not hold. */
static void held(const uint8_t *block, uint32_t len, const fos_exif_t *found)
{
    const uint32_t looked = len > SCAN_BYTES ? SCAN_BYTES : len;
    uint32_t seen = 0;
    if (found->count > FOS_EXIF_KEYS) fail("more fields than there are");
    for (uint32_t i = 0; i < found->count; i++) {
        const uint32_t key = found->order[i];
        if (key >= FOS_EXIF_KEYS) fail("a field that is none");
        if (seen >> key & 1) fail("a field found twice");
        seen |= 1u << key;
        const fos_exif_value_t *v = &found->value[key];
        if (key <= FOS_EXIF_LENS) {
            const uintptr_t first = (uintptr_t)block, at = (uintptr_t)v->text;
            if (v->a < 1 || v->a > 1024) fail("a text of no length, or longer than 1024");
            if (at < first || at - first > looked || v->a > looked - (at - first)) fail("a text outside the block");
            const uint8_t *text = (const uint8_t *)v->text;
            for (uint32_t n = 0; n < v->a; n++)
                if (!text[n]) fail("a NUL in a text");
            if (blank(text[0]) || blank(text[v->a - 1])) fail("white space at a text's end");
        } else if (key == FOS_EXIF_ORIENTATION) {
            if (v->a < 1 || v->a > 8) fail("an orientation that is none");
        } else if (key == FOS_EXIF_ISO) {
            if (v->a < 1 || v->a > 0x7fffffffu) fail("an ISO of 0, or past 31 bits");
        } else if (key == FOS_EXIF_EXPOSURE) {
            if (!v->a || !v->b) fail("an exposure with a 0 in it");
        } else if (key <= FOS_EXIF_FOCAL) {
            /* One 32-bit number over another that is not 0. */
            if (!(v->number >= 0.0 && v->number <= 4294967295.0)) fail("an aperture or a focal length no fraction gives");
        } else {
            /* Three of them, as degrees, minutes and seconds. */
            if (!(fabs(v->number) <= 4294967295.0 * (1.0 + 1.0 / 60.0 + 1.0 / 3600.0) + 1.0))
                fail("degrees no three fractions give");
        }
    }
}

/* The two readings say the same, a text by its place in its block. */
static int same(const fos_exif_t *a, const uint8_t *in_a, const fos_exif_t *b, const uint8_t *in_b)
{
    if (a->count != b->count || memcmp(a->order, b->order, a->count)) return 0;
    for (uint32_t i = 0; i < a->count; i++) {
        const uint32_t key = a->order[i];
        const fos_exif_value_t *va = &a->value[key], *vb = &b->value[key];
        if (key <= FOS_EXIF_LENS) {
            if (va->a != vb->a || (const uint8_t *)va->text - in_a != (const uint8_t *)vb->text - in_b) return 0;
        } else if (key <= FOS_EXIF_ISO) {
            if (va->a != vb->a) return 0;
        } else if (key == FOS_EXIF_EXPOSURE) {
            if (va->a != vb->a || va->b != vb->b) return 0;
        } else if (memcmp(&va->number, &vb->number, sizeof(double))) {
            return 0;
        }
    }
    return 1;
}

static void check(const uint8_t *bytes, uint32_t len)
{
    fos_exif_t found, again;
    /* In an allocation of exactly its size: the sanitizer's red zone begins
     * at the block's end. (Nothing of a block of no bytes is read.) */
    uint8_t *exact = malloc(len ? len : 1);
    /* And among other bytes, which must not change the answer. */
    const uint32_t before = upto(8), after = 1 + upto(8);
    uint8_t *among = malloc(before + len + after);
    if (!exact || !among) fail("no memory for the block");
    if (len) memcpy(exact, bytes, len);
    for (uint32_t i = 0; i < before; i++) among[i] = (uint8_t)next();
    if (len) memcpy(among + before, bytes, len);
    for (uint32_t i = 0; i < after; i++) among[before + len + i] = (uint8_t)next();

    s_block = exact;
    s_block_len = len;
    fos_exif_read(exact, len, &found);
    held(exact, len, &found);
    fos_exif_read(among + before, len, &again);
    held(among + before, len, &again);
    if (!same(&found, exact, &again, among + before)) fail("other bytes around the block changed what was read");

    s_read++;
    if (found.count) s_with_fields++;
    s_fields += found.count;
    for (uint32_t i = 0; i < found.count; i++) s_found[found.order[i]]++;
    s_block = NULL;
    s_block_len = 0;
    free(among);
    free(exact);
}

/* ---------------------------------------------------------------- rounds */

static uint8_t s_one_bytes[384 * 1024], s_two_bytes[1024 * 1024];

static void start(uint64_t part, uint64_t number)
{
    s_random = s_seed * 0x9E3779B97F4A7C15ull + part * 0xD1B54A32D192ED03ull + number;
    next();
}

/* One block: as made, changed, cut, pushed across the 256 KiB that are
 * looked at, or any bytes behind a JPEG's first two. */
static void one(uint64_t round)
{
    static const uint8_t wilds[] = {0, 0, 5, 20, 50, 90};
    bytes_t block = {s_one_bytes, 0, sizeof(s_one_bytes)};
    snprintf(s_where, sizeof(s_where), "round %llu (the third argument runs it alone)", (unsigned long long)round);
    start(1, round);
    jpeg(&block, PICK(wilds));
    switch (upto(9)) {
    case 0: mutate(&block); break;
    case 1: block.len = upto(block.len); break;
    case 2:
        mutate(&block);
        block.len = upto(block.len);
        break;
    case 3:
        if (round % 16 == 0) {
            /* Segments in front, so that the EXIF lies about the scan's end. */
            static uint8_t pad[65000];
            bytes_t front = {s_two_bytes, 0, sizeof(s_two_bytes)};
            int64_t left = (int64_t)SCAN_BYTES - 2 * (int64_t)block.len - 20 + upto(2 * block.len + 40);
            put8(&front, 0xFF);
            put8(&front, 0xD8);
            while (left > 0) {
                const uint32_t n = left > 65000 ? 65000 : (uint32_t)left;
                segment(&front, 0xE0, pad, n > 4 ? n - 4 : 0, -1);
                left -= n;
            }
            if (block.len > 2) put(&front, block.at + 2, block.len - 2);
            block = front;
        }
        break;
    case 4: {
        block.len = 2;
        for (uint32_t n = upto(200); n-- > 0;) {
            static const uint8_t marks[] = {0xFF, 0xE1, 0x00};
            const uint32_t which = upto(4);
            put8(&block, which < COUNT(marks) ? marks[which] : upto(255));
        }
        break;
    }
    default: break;
    }
    check(block.at, block.len);
}

/* Every prefix of a few whole blocks, and every byte of them set to seven
 * values. */
static void every_cut_and_byte(void)
{
    for (uint32_t n = 0; n < 40; n++) {
        static const uint8_t wilds[] = {0, 0, 5};
        bytes_t block = {s_one_bytes, 0, sizeof(s_one_bytes)};
        snprintf(s_where, sizeof(s_where), "block %u of the prefixes and single bytes", (unsigned)n);
        start(0, n);
        jpeg(&block, wilds[n % 3]);
        if (block.len > 3000) continue;
        for (uint32_t cut = 0; cut <= block.len; cut++) check(block.at, cut);
        for (uint32_t at = 0; at < block.len; at++) {
            const uint8_t was = block.at[at];
            const uint8_t values[] = {0x00, 0x01, 0x7F, 0x80, 0xFF, was ^ 0x01, was ^ 0x80};
            for (uint32_t v = 0; v < COUNT(values); v++) {
                block.at[at] = values[v];
                check(block.at, block.len);
            }
            block.at[at] = was;
        }
    }
}

int main(int argc, char **argv)
{
    const uint64_t rounds = argc > 1 ? strtoull(argv[1], NULL, 10) : 200000;
    if (argc > 2) s_seed = strtoull(argv[2], NULL, 10);
#ifdef FUZZ_ASAN
    __sanitizer_set_death_callback(where);
#endif
    if (argc > 3) {
        one(strtoull(argv[3], NULL, 10));
    } else {
        every_cut_and_byte();
        for (uint64_t round = 0; round < rounds; round++) one(round);
    }
    printf("seed %llu: %llu blocks read, %llu with fields (%llu fields)\n", (unsigned long long)s_seed,
           (unsigned long long)s_read, (unsigned long long)s_with_fields, (unsigned long long)s_fields);
    for (uint32_t key = 0; key < FOS_EXIF_KEYS; key++)
        printf("%s %llu%s", k_names[key], (unsigned long long)s_found[key], key + 1 < FOS_EXIF_KEYS ? "  " : "\n");
    /* A run that found no field of some kind tested nothing of it. */
    if (argc <= 3 && rounds >= 20000) {
        s_where[0] = 0;
        for (uint32_t key = 0; key < FOS_EXIF_KEYS; key++)
            if (!s_found[key]) {
                printf("FAILED: no block gave a %s: the blocks made here no longer reach it\n", k_names[key]);
                return 1;
            }
    }
    printf("OK: every block read inside itself\n");
    return 0;
}
