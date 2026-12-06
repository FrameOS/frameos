/*
 * A USB stick made of one picture, for a Samsung EMDX (the EM32DX) that shows
 * what it finds in a stick's SAMSUNG_E-Paper folder: a 64 MiB disk with one
 * FAT16 partition, that folder, and in it a 24-bit BMP computed from the panel
 * buffer as the host reads it. Nothing of the disk is kept but the folders;
 * what the host writes (the EMDX writes and deletes a test file and makes a
 * VXTStorage folder) is kept in an overlay the caller gives, so it reads back
 * what it wrote. Pure: usb_disk_panel.c puts it on the USB port, and
 * main/tests/test_fos_usb_disk.c checks it sector by sector.
 *
 * The panel buffer is RGB565, little-endian, the panel's rows. A frame turned
 * 90 or 270 degrees has its picture turned back in the file: the display
 * turns a picture itself (its own portrait or landscape setting), so the
 * file holds the scene upright, as it was drawn.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_USB_VOLUME_SECTOR 512u
#define FOS_USB_VOLUME_SECTORS 131072u /* 64 MiB */
#define FOS_USB_VOLUME_FOLDER "SAMSUNG_E-Paper"

typedef struct {
    const uint8_t *pixels; /* RGB565, the panel's width x height */
    uint16_t width, height;
    uint16_t turn;   /* the frame's rotation: 0, 90, 180 or 270 */
    uint32_t number; /* the file is frameos-<number>.bmp */
    uint32_t serial; /* the volume's serial number */
    uint16_t fat_date, fat_time;
} fos_usb_picture_t;

typedef struct {
    fos_usb_picture_t pic;
    uint32_t bmp_width, bmp_height, row_bytes;
    uint32_t file_bytes, file_clusters, file_sectors;
    char name[32];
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
/* The picture's file name for a picture number. */
void fos_usb_volume_file_name(uint32_t number, char *out, size_t len);

/* A new stick for `pic`: `seen` takes fos_usb_volume_seen_bytes, `overlay`
 * fos_usb_volume_overlay_bytes(capacity) (or NULL and 0: writes are dropped). */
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
