/*
 * A Samsung EMDX color e-paper display on the network, from the board
 * (docs/usb-disk.md "The display on the network"): MDC on TCP 1515 behind
 * TLS and the display's PIN (fos_mdc.h has the bytes).
 *
 * Two things go over it:
 * - What the display says of itself: its battery, whether it is on its
 *   charger, its name, serial and software, and whether its network stays up
 *   while it sleeps (network standby, which the frame can set: `emdx_standby`)
 *   and which source it plays (its Content source in Samsung's app: the
 *   board makes it Phone after each picture it sends, USB when it is the
 *   display's stick).
 *   Read once the board has Wi-Fi and again with every picture, logged as
 *   `emdx:status`, and the battery goes into the frame's metrics as the
 *   frame's own (a USB disk board has none of its own: it is the display's).
 * - The picture, where the frame sends it over the network
 *   (`picture_via` network) instead of being the display's USB stick: the
 *   board serves it from a listener of its own, on the address it reaches
 *   the display from, for one push, and the content download command hands
 *   the display its URL. The USB disk panel (usb_disk_panel.c) hands its
 *   pictures here then (fos_usb_disk_set_network_sink).
 *
 * The work is a task of its own, made when there is some and gone once done.
 * The PIN is never logged.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "usb_disk_volume.h"

typedef struct {
    bool known;            /* read since boot */
    int battery;           /* percent, -1 not known */
    bool plugged_in;       /* on its charger */
    int network_standby;   /* 0 off, 1 on, -1 not known */
    int content_source;    /* FOS_MDC_SOURCE_* (fos_mdc.h), -1 not known */
    char name[40];
    char serial[24];
    char software[24];
    uint32_t read_at_s;    /* uptime of the reading */
} fos_emdx_status_t;

/* Reads the frame's settings (emdx_host, emdx_pin, emdx_standby) again and,
 * when a display is named, asks for a status read. At boot and when a plane
 * changes one. */
void fos_emdx_config_changed(void);
/* Whether a display is named (a host and a PIN). */
bool fos_emdx_configured(void);
/* A status read, soon: after a picture, or when a plane asks. */
void fos_emdx_check(void);
/* The last reading; false when none was made since boot. */
bool fos_emdx_status(fos_emdx_status_t *out);

/* The USB disk panel's network sink (usb_disk_panel.h): `pic` goes to the
 * display over the network. A file the panel owns (`owned`) is kept and
 * tried until it is served or a newer picture takes its place, then
 * released; a picture of the panel buffer (`wait`) is pushed before this
 * returns, or given up. False when no display is named. */
bool fos_emdx_show(const fos_usb_picture_t *pic, uint8_t *owned, void (*release)(void *), bool wait);
