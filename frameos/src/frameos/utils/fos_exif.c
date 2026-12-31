/* What a JPEG's EXIF says of the photo: fos_exif.h. */
#include "fos_exif.h"

#define SCAN_BYTES (256 * 1024)
#define MAX_ENTRIES 512
#define MAX_TEXT 1024

/* A block of the bytes read: the file as far as it is looked at, and the
 * TIFF block inside its APP1 segment, in which every offset is from the
 * block's first byte. */
typedef struct {
    const uint8_t *at;
    uint32_t len; /* the TIFF block's: 8 to 65,527 */
    uint8_t big;  /* "MM", and a JPEG's own numbers: the high byte first */
    fos_exif_t *out;
} tiff_t;

/* One, two or four bytes at `offset` as a number, 0 with `*ok` cleared where
 * they are not all inside the block. Every byte is read here first: what
 * looks at one again (a text's white space) has had it from here. */
static uint32_t number(const tiff_t *t, uint32_t offset, uint32_t bytes, int *ok)
{
    if (offset > t->len || t->len - offset < bytes) {
        *ok = 0;
        return 0;
    }
    uint32_t value = 0;
    for (uint32_t i = 0; i < bytes; i++) value = value << 8 | t->at[offset + (t->big ? i : bytes - 1 - i)];
    return value;
}

/* A TIFF type's bytes: BYTE, ASCII, SHORT, LONG, RATIONAL and the rest. */
static const uint8_t k_sizes[13] = {0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8};

/* An entry's type, how many values it holds and where they are: in its last
 * four bytes when they fit there, else where those point, all of them
 * inside the block. 0 for an entry with no values to read. */
static int value_at(const tiff_t *t, uint32_t entry, uint32_t *type, uint32_t *count, uint32_t *at)
{
    int ok = 1;
    *type = number(t, entry + 2, 2, &ok);
    *count = number(t, entry + 4, 4, &ok);
    /* More values than the block has bytes cannot be inside it, and what is
     * left fits 32 bits. */
    if (!ok || *type > 12 || *count == 0 || *count > t->len) return 0;
    uint32_t total = k_sizes[*type] * *count;
    if (total == 0) return 0;
    if (total <= 4) {
        *at = entry + 8;
        return 1;
    }
    *at = number(t, entry + 8, 4, &ok);
    return ok && *at <= t->len && total <= t->len - *at;
}

/* A field found: where it stands is where it was first found, what it says
 * is what was found last. */
static fos_exif_value_t *found(const tiff_t *t, int key)
{
    fos_exif_t *o = t->out;
    uint32_t i = 0;
    while (i < o->count && o->order[i] != key) i++;
    if (i == o->count) o->order[o->count++] = (uint8_t)key;
    return &o->value[key];
}

static int blank(uint8_t c)
{
    return c == ' ' || (c >= 9 && c <= 13);
}

/* An ASCII value up to its NUL, 1024 bytes of it at most, without the white
 * space around it; its length. */
static uint32_t text_of(const tiff_t *t, uint32_t entry, const uint8_t **text)
{
    uint32_t type, count, at;
    if (!value_at(t, entry, &type, &count, &at) || type != 2) return 0;
    if (count > MAX_TEXT) count = MAX_TEXT;
    const uint8_t *p = t->at + at;
    uint32_t n = 0;
    int ok = 1;
    while (n < count && number(t, at + n, 1, &ok)) n++; /* to a NUL, or to the block's end */
    while (n && blank(p[n - 1])) n--;
    while (n && blank(*p)) {
        p++;
        n--;
    }
    *text = p;
    return n;
}

static void text(const tiff_t *t, int key, uint32_t entry)
{
    const uint8_t *at;
    uint32_t n = text_of(t, entry, &at);
    if (n) {
        fos_exif_value_t *v = found(t, key);
        v->text = (const char *)at;
        v->a = n;
    }
}

/* A SHORT or a LONG. */
static uint32_t whole(const tiff_t *t, uint32_t entry, int *ok)
{
    uint32_t type, count, at;
    if (!value_at(t, entry, &type, &count, &at) || (type != 3 && type != 4)) {
        *ok = 0;
        return 0;
    }
    return number(t, at, type == 3 ? 2 : 4, ok);
}

/* The `index`th RATIONAL of an entry. */
static int fraction(const tiff_t *t, uint32_t entry, uint32_t index, uint32_t *num, uint32_t *den)
{
    uint32_t type, count, at;
    int ok = value_at(t, entry, &type, &count, &at);
    if (!ok || type != 5 || index >= count) return 0;
    *num = number(t, at + index * 8, 4, &ok);
    *den = number(t, at + index * 8 + 4, 4, &ok);
    return ok;
}

/* Degrees, minutes and seconds as degrees. */
static int degrees(const tiff_t *t, uint32_t entry, double *out)
{
    static const double divisors[3] = {1.0, 60.0, 3600.0};
    double total = 0.0;
    for (uint32_t i = 0; i < 3; i++) {
        uint32_t num, den;
        if (!fraction(t, entry, i, &num, &den) || den == 0) return 0;
        total += (double)num / (double)den / divisors[i];
    }
    *out = total;
    return 1;
}

enum { IFD0, IFD_EXIF, IFD_GPS };

/* One directory: the first, which points at the other two, the camera's
 * settings, or where the photo was taken. */
static void ifd(const tiff_t *t, uint32_t offset, int which)
{
    int ok = 1;
    uint32_t count = number(t, offset, 2, &ok);
    if (!ok) return;
    if (count > MAX_ENTRIES) count = MAX_ENTRIES;
    int32_t exif = -1, gps = -1;
    /* Latitude and longitude: the last of each that was found counts, a
     * reference or degrees that could not be read too. */
    uint8_t have[2] = {0, 0}, below[2] = {0, 0};
    double degree[2];
    for (uint32_t i = 0; i < count; i++) {
        uint32_t entry = offset + 2 + i * 12, num, den;
        ok = 1;
        uint32_t tag = number(t, entry, 2, &ok);
        if (!ok) break; /* past the block's end, and so is every entry after it */
        if (which == IFD0) {
            switch (tag) {
            case 0x010F: text(t, FOS_EXIF_MAKE, entry); break;
            case 0x0110: text(t, FOS_EXIF_MODEL, entry); break;
            case 0x013B: text(t, FOS_EXIF_ARTIST, entry); break;
            case 0x8298: text(t, FOS_EXIF_COPYRIGHT, entry); break;
            case 0x0112: {
                uint32_t v = whole(t, entry, &ok);
                if (ok && v >= 1 && v <= 8) found(t, FOS_EXIF_ORIENTATION)->a = v;
                break;
            }
            case 0x8769:
            case 0x8825: {
                /* The last pointer there is counts, one out of the block too. */
                uint32_t v = whole(t, entry, &ok);
                int32_t to = ok && v < t->len ? (int32_t)v : -1;
                if (tag == 0x8769) exif = to;
                else gps = to;
                break;
            }
            }
        } else if (which == IFD_EXIF) {
            switch (tag) {
            case 0x9003: text(t, FOS_EXIF_DATE, entry); break;
            case 0xA434: text(t, FOS_EXIF_LENS, entry); break;
            case 0x8827: {
                /* No more than 31 bits: a 32-bit host reads it as an int. */
                uint32_t v = whole(t, entry, &ok);
                if (ok && v >= 1 && v <= 0x7fffffffu) found(t, FOS_EXIF_ISO)->a = v;
                break;
            }
            case 0x829A:
                if (fraction(t, entry, 0, &num, &den) && num && den) {
                    fos_exif_value_t *v = found(t, FOS_EXIF_EXPOSURE);
                    v->a = num;
                    v->b = den;
                }
                break;
            case 0x829D:
            case 0x920A:
                if (fraction(t, entry, 0, &num, &den) && den)
                    found(t, tag == 0x829D ? FOS_EXIF_FNUMBER : FOS_EXIF_FOCAL)->number = (double)num / (double)den;
                break;
            }
        } else if (tag >= 1 && tag <= 4) {
            /* 1 and 2 the latitude's reference and degrees, 3 and 4 the longitude's. */
            uint32_t axis = (tag - 1) >> 1;
            if (tag & 1) {
                const uint8_t *at;
                below[axis] = text_of(t, entry, &at) == 1 && *at == (axis ? 'W' : 'S');
            } else {
                have[axis] = (uint8_t)degrees(t, entry, &degree[axis]);
            }
        }
    }
    if (which == IFD0) {
        if (exif >= 0) ifd(t, (uint32_t)exif, IFD_EXIF);
        if (gps >= 0) ifd(t, (uint32_t)gps, IFD_GPS);
    } else if (which == IFD_GPS) {
        for (int axis = 0; axis < 2; axis++)
            if (have[axis]) found(t, FOS_EXIF_LATITUDE + axis)->number = below[axis] ? -degree[axis] : degree[axis];
    }
}

void fos_exif_read(const void *bytes, size_t len, fos_exif_t *out)
{
    /* The file as far as it is looked at, read as the block inside it is:
     * a JPEG's numbers have the high byte first. */
    tiff_t file = {bytes, len > SCAN_BYTES ? SCAN_BYTES : (uint32_t)len, 1, out};
    int ok = 1;
    out->count = 0;
    if (number(&file, 0, 2, &ok) != 0xFFD8) return;
    /* The segments from the start of the file to the first APP1 that is
     * EXIF, or to the picture's own data. */
    uint32_t pos = 2;
    while (number(&file, pos, 1, &ok) == 0xFF) {
        uint32_t at = pos + 1, marker;
        while ((marker = number(&file, at, 1, &ok)) == 0xFF) at++;
        if (!ok || marker == 0xDA || marker == 0xD9) return;
        if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD8)) { /* no length follows */
            pos = at + 1;
            continue;
        }
        uint32_t segment = number(&file, at + 1, 2, &ok);
        if (!ok || segment < 2) return;
        int whole = 1; /* "Exif", two zeros, all of them there */
        if (marker == 0xE1 && number(&file, at + 3, 4, &whole) == 0x45786966 && number(&file, at + 7, 2, &whole) == 0 &&
            whole) {
            tiff_t t;
            uint32_t room = file.len - (at + 9);
            if (segment < 16) return;
            t.at = file.at + at + 9;
            t.len = segment - 8 < room ? segment - 8 : room;
            t.out = out;
            if (t.len < 8) return;
            t.big = 0;
            uint32_t order = number(&t, 0, 2, &ok); /* the same two letters, so in either order */
            if (order == 0x4D4D) t.big = 1; /* "MM" */
            else if (order != 0x4949) return; /* "II" */
            if (number(&t, 2, 2, &ok) != 42) return;
            uint32_t first = number(&t, 4, 4, &ok);
            if (first < t.len) ifd(&t, first, IFD0);
            return;
        }
        pos = at + 1 + segment;
    }
}
