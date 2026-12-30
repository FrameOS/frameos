/*
 * What a JPEG's EXIF says of the photo: the camera, the lens, the exposure,
 * when and where (utils/exif.nim, which is this file's Nim side and makes
 * the JSON an app reads). One file for every host.
 *
 * The bytes are a photo's as they came off a card or the network, so every
 * read is of an offset checked against the block it is in, by one function
 * (`number`, the one door to the bytes): malformed input stops the reading
 * and what was read so far stays. No allocation and no copy: a text is
 * where it lies in the bytes read. tests/fuzz_fos_exif.c holds it to that.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

/* The fields, in the order utils/exif.nim names them (ExifKeys). */
enum {
    FOS_EXIF_MAKE,
    FOS_EXIF_MODEL,
    FOS_EXIF_ARTIST,
    FOS_EXIF_COPYRIGHT,
    FOS_EXIF_DATE,
    FOS_EXIF_LENS, /* the last of the texts */
    FOS_EXIF_ORIENTATION,
    FOS_EXIF_ISO, /* the last of the whole numbers */
    FOS_EXIF_EXPOSURE, /* seconds, as the two numbers of a fraction */
    FOS_EXIF_FNUMBER,
    FOS_EXIF_FOCAL,
    FOS_EXIF_LATITUDE,
    FOS_EXIF_LONGITUDE, /* the numbers: degrees, south and west below zero */
    FOS_EXIF_KEYS
};

typedef struct {
    const char *text; /* a text's first byte, in the bytes read */
    uint32_t a, b;       /* a text's length; a whole number; an exposure's two */
    double number;
} fos_exif_value_t;

typedef struct {
    uint8_t count;                /* how many fields were found */
    uint8_t order[FOS_EXIF_KEYS]; /* which, in the order they were first found */
    fos_exif_value_t value[FOS_EXIF_KEYS];
} fos_exif_t;

/* Reads the EXIF block of the JPEG in `data`, of which the first 256 KiB
 * are looked at. `out->count` is 0 where there is none. */
void fos_exif_read(const void *data, size_t len, fos_exif_t *out);
