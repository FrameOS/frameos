/*
 * A USB stick made of one picture, for a display that shows what it finds on
 * a stick (a Samsung EMDX reads its SAMSUNG_E-Paper folder): a 64 MiB disk
 * with one FAT16 partition, a folder (or none) and in it one file. The file is
 * either a 24-bit BMP computed from an RGB565 panel buffer as the host reads
 * it, or bytes handed in as they are (the PNG a control plane drew).
 * Nothing of the disk is kept but its folders; what the host writes (the EMDX
 * writes and deletes a test file and makes a VXTStorage folder) is kept in an
 * overlay the caller gives, so it reads back what it wrote. Pure:
 * usb_disk_panel.c puts it on the USB port, and main/tests/test_fos_usb_disk.c
 * checks it sector by sector.
 *
 * The panel buffer is RGB565, little-endian, the canvas's rows: a frame
 * turned 90 or 270 degrees draws on a canvas of the turned shape, and the BMP
 * is that canvas turned clockwise by `turn` into the display's own shape, as
 * every panel's picture is (a display such as the EM32DX only shrinks a
 * picture of another shape into its middle).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_USB_VOLUME_SECTOR 512u
#define FOS_USB_VOLUME_SECTORS 131072u /* 64 MiB */
#define FOS_USB_VOLUME_NAME_MAX 64 /* a folder's or a file's name, its long name */
#define FOS_USB_VOLUME_FILE_DEFAULT "frameos-{n}"

typedef struct {
    /* The picture: `file` bytes as they are, else a BMP of `pixels`. */
    const uint8_t *file;
    uint32_t file_len;
    const char *extension; /* `file`'s: "png", "jpg" */
    const uint8_t *pixels; /* RGB565, the panel's width x height */
    uint16_t width, height;
    uint16_t turn; /* the frame's rotation: 0, 90, 180 or 270 */
    /* Served this many times its size, each pixel a block of this side (0
     * is 1): a picture rendered at part of the display's size is served at
     * the display's own, so the display scales nothing. Scaled, a picture
     * dithered to the inks has colors between them, which an EMDX dithers
     * again. */
    uint8_t scale;
    /* Where it goes and what it is called: `folder` "" is the root, `name`
     * the file's name without its extension, "{n}" in it the picture's
     * number (fos_usb_volume_file_name). */
    const char *folder;
    const char *name;
    uint32_t number;
    uint32_t serial; /* the volume's serial number */
    uint16_t fat_date, fat_time;
} fos_usb_picture_t;

typedef struct {
    fos_usb_picture_t pic;
    uint32_t bmp_width, bmp_height, row_bytes;
    uint32_t file_bytes, file_clusters, file_sectors;
    char folder[FOS_USB_VOLUME_NAME_MAX];
    char name[FOS_USB_VOLUME_NAME_MAX + 16];
    uint8_t short_name[11];
    /* What the host wrote: `capacity` sectors, found by an open-addressed
     * table of twice as many slots. */
    uint32_t *keys;
    uint16_t *slots;
    uint8_t *data;
    uint32_t capacity, used;
    bool overflowed;
    /* Which of the picture's sectors the host has read. */
    uint8_t *seen;
    uint32_t seen_count;
} fos_usb_volume_t;

/* Bytes for the `seen` map of a width x height panel's picture. */
size_t fos_usb_volume_seen_bytes(int width, int height);
/* Bytes for an overlay of `capacity` sectors (a power of two). */
size_t fos_usb_volume_overlay_bytes(uint32_t capacity);
/* Whether `name` may name a folder or a file on the stick: 1 to 63 bytes of
 * printable ASCII, none of the characters FAT refuses (" * / : < > ? \ |),
 * not "." or "..", no leading or trailing space or dot. "" is a valid folder
 * (the root) and no valid file name. */
bool fos_usb_volume_name_ok(const char *name);
/* Whether `pattern` names a file on the stick: with each "{n}" a picture's
 * number of up to ten digits, a valid name of at most 58 bytes (an extension
 * goes after it). */
bool fos_usb_volume_pattern_ok(const char *pattern);
/* The file's name: `pattern` (a bad or empty one is FOS_USB_VOLUME_FILE_DEFAULT)
 * with "{n}" replaced by `number`, then "." and `extension`. */
void fos_usb_volume_file_name(const char *pattern, uint32_t number, const char *extension, char *out,
                              size_t len);

/* The size a frame renders its USB disk's picture at on the device: the
 * frame's `width` x `height`, halved (each side, rounded down) until the
 * RGB565 canvas, which is the panel buffer, and `reserve` bytes beside it fit
 * `psram` bytes, and no smaller than 64 pixels a side. The display scales the
 * picture to its glass: half a 1440x2560 EM32DX's on an 8 MB board. Only the
 * board renders at this size: a plane draws a thin client's at the whole. */
void fos_usb_volume_fit(int *width, int *height, size_t psram, size_t reserve);

/* A new stick for `pic`: `seen` takes fos_usb_volume_seen_bytes (for a file
 * handed in, (file_len / 512 + 8) / 8), `overlay`
 * fos_usb_volume_overlay_bytes(capacity) (or NULL and 0: writes are dropped).
 * A folder that is no valid name puts the file in the root. */
void fos_usb_volume_begin(fos_usb_volume_t *v, const fos_usb_picture_t *pic, uint8_t *seen,
                          void *overlay, uint32_t capacity);
/* One sector as the host reads it. */
void fos_usb_volume_read(fos_usb_volume_t *v, uint32_t lba, uint8_t *out);
/* One sector the host wrote: false when the overlay is full (dropped). */
bool fos_usb_volume_write(fos_usb_volume_t *v, uint32_t lba, const uint8_t *in);
/* Whether the host has read every sector of the picture. */
bool fos_usb_volume_read_whole(const fos_usb_volume_t *v);
/* The first sector of the picture's file, and how many it has. */
uint32_t fos_usb_volume_file_lba(const fos_usb_volume_t *v);
