/*
 * The USB disk panel (USB_DISK): an ESP32-S3 that is a USB stick for a
 * display that shows what it finds on one (a Samsung EMDX reads its
 * SAMSUNG_E-Paper folder). Each picture is a new stick of one file
 * (usb_disk_volume.h): a 24-bit BMP computed from the panel buffer as the
 * display reads it, or a file handed in whole (a thin client's PNG, drawn by
 * the control plane). Between pictures the stick is unplugged and plugged
 * back in software (the EMDX copies a stick's pictures only when one is put
 * in), or, with no replug, its disk is swapped as a card reader's card is:
 * none until the host has seen none, then the new one, said to have changed.
 *
 * The chip's USB port is the display's: the OTG controller takes the PHY from
 * USB-Serial/JTAG, so the console is the UART's alone (main.c claims the
 * pads for it, fos_usb_pads_claim).
 *
 * Or the pictures go another way (`sink`: an EMDX over the network,
 * main/fos_emdx.c, `picture_via` network): the same files, numbered and
 * named the same, handed to the sink, and the USB port is left alone (the
 * board only takes its power from it).
 * Only on an ESP32-S3; elsewhere the panel does not start.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "usb_disk_volume.h"

/* How long a picture waits for the host to read it whole, by default. */
#define FOS_USB_DISK_READ_WAIT_MS 60000u
/* How long a replug stays unplugged, by default: what the EMDX took. */
#define FOS_USB_DISK_REPLUG_MS 1500u
/* The size a USB disk's picture is when nothing says otherwise. */
#define FOS_USB_DISK_WIDTH 1920
#define FOS_USB_DISK_HEIGHT 1080
/* What the renders keep beside the canvas (frameos_display.c's
 * FOS_RENDER_PSRAM_RESERVE), for fos_usb_volume_fit. */
#define FOS_USB_DISK_PSRAM_RESERVE (1536u * 1024u)

/* What the display shows a picture in (usb_inks, docs/usb-disk.md "Colors"):
 * any color, the picture as it is (a TV), or the six inks of E Ink's
 * Spectra 6, which the board's runtime dithers its render to and writes in
 * their pure colors (a Samsung EMDX shows a pure one as its ink, and
 * dithers anything else again). */
#define FOS_USB_INKS_RGB 0
#define FOS_USB_INKS_SPECTRA6 1

typedef struct {
    char folder[FOS_USB_VOLUME_NAME_MAX]; /* "" the root */
    char file[FOS_USB_VOLUME_NAME_MAX];   /* the file's name, "{n}" its number; "" the default */
    uint32_t replug_ms;                   /* 0: no replug, a medium change instead */
    uint32_t read_wait_ms;                /* 0: FOS_USB_DISK_READ_WAIT_MS */
    uint16_t turn;                        /* the frame's rotation: the picture is the canvas
                                           * turned clockwise by it, into the display's shape */
    uint8_t inks;                         /* FOS_USB_INKS_* */
    /* The next picture's number, never one the stick has used (the EM32DX
     * keeps a copy of every picture by its name and shows that copy for a
     * name it has seen); NULL counts from 1 at every start. */
    uint32_t (*next_number)(void);
    /* Where the pictures go when not on the stick: `pic` as the stick would
     * have served it (its folder, name and number set), `owned` the file the
     * sink holds and hands to `release` once done, `wait` for the panel
     * buffer, which nothing draws into until the call returns. NULL: the
     * stick. */
    bool (*sink)(const fos_usb_picture_t *pic, uint8_t *owned, void (*release)(void *), bool wait);
} fos_usb_disk_config_t;

/* Whether this firmware can be a USB disk (an ESP32-S3 build). */
bool fos_usb_disk_available(void);
/* Before the panel starts: where the picture goes and how it is put in. */
void fos_usb_disk_configure(const fos_usb_disk_config_t *config);
/* The panel buffer's picture: RGB565, `width` x `height`, the canvas's shape
 * (frameos_display.c gives the panel the canvas's): the stick serves it
 * turned by the config's `turn`, in the display's own shape. */
void fos_usb_disk_set_picture(int width, int height);
/* The display's inks (FOS_USB_INKS_*): what the runtime dithers the canvas
 * to before the stick serves it (embedded_main.nim). */
uint8_t fos_usb_disk_inks(void);

/* The panel table's entry points. Init starts the stick (no medium until
 * the first picture) and is 0 when it runs; display shows the panel buffer
 * and returns once the host has read it whole, none took the stick, or the
 * read wait ran out. Clear and sleep do nothing: the display keeps what it
 * showed. */
int fos_usb_disk_init(void);
void fos_usb_disk_clear(void);
void fos_usb_disk_display(uint8_t *buf);
void fos_usb_disk_sleep(void);

/* A file the stick serves as it is, `len` bytes of `extension` ("png"): a
 * thin client's picture. The stick holds `bytes` until the next picture is
 * in and then calls `release(bytes)`. Returns at once (the host reads it
 * from memory meanwhile); false when the stick is not running (then `bytes`
 * is the caller's still). */
bool fos_usb_disk_show_file(uint8_t *bytes, size_t len, const char *extension, void (*release)(void *));

/* What a person at the plane sees of the stick, whose console is the UART's
 * alone: `log` (frameos_nim_log_hook) takes one JSON line a picture as it
 * goes in (`usb_disk:in`) and one when the host has read it whole
 * (`usb_disk:read`) or has not (`usb_disk:unread`: no host took the stick,
 * or it stopped reading), and the stick's start or why it did not. The
 * stick records them where they happen; fos_usb_disk_report says them, on
 * the render task, which calls it whenever it waits. */
void fos_usb_disk_set_log(void (*log)(const char *line));
void fos_usb_disk_report(void);

typedef struct {
    bool running;      /* the stick is on the USB port */
    bool host;         /* a host has it (configured) */
    uint32_t number;   /* the picture it serves, 0 none yet */
    bool read_whole;   /* the host has read that picture to its end */
    uint32_t read_ms;  /* how long that took from its plug-in, 0 not yet */
    uint32_t file_bytes;
} fos_usb_disk_status_t;
void fos_usb_disk_status(fos_usb_disk_status_t *out);
