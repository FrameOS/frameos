/*
 * A reset asked for over a USB CDC port's control lines, the way a USB-UART
 * bridge's auto-reset circuit answers them (fos_usb_cdc.c: the ESP32-S31's
 * USB OTG port, which has no such circuit and no USB-Serial/JTAG behind it).
 *
 * The circuit esptool drives: EN (the chip's reset) is low while RTS is on
 * and DTR off, and IO0 (download mode) is low while DTR is on and RTS off.
 * The chip starts when EN goes back up, in download mode if IO0 is low by
 * then. A host sets the two lines one request at a time, so between "EN low"
 * and "IO0 low" it may pass through both on, and a real board's EN rises
 * slowly enough not to notice: here IO0 is looked for until
 * FOS_USB_RESET_GRACE_MS after EN went up, and the reset is plain if it
 * never came.
 *
 * Pure (host-tested, tests/test_fos_usb_reset.c).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define FOS_USB_RESET_GRACE_MS 30

typedef enum {
    FOS_USB_RESET_NONE = 0,
    /* Start the firmware again. */
    FOS_USB_RESET_APP,
    /* Start in the ROM's download mode (esptool's "default reset"). */
    FOS_USB_RESET_DOWNLOAD,
} fos_usb_reset_t;

typedef struct {
    bool en_low;    /* the lines hold EN low now */
    bool releasing; /* EN went up, IO0 not seen yet */
    uint32_t released_ms;
} fos_usb_reset_state_t;

/* The lines changed (DTR and RTS as the host set them, at `now_ms`). What to
 * do at once: DOWNLOAD when IO0 is low within the grace after EN went up,
 * else NONE. */
fos_usb_reset_t fos_usb_reset_lines(fos_usb_reset_state_t *state, bool dtr, bool rts, uint32_t now_ms);

/* Polled: APP once the grace after EN went up has passed without IO0 low,
 * else NONE. */
fos_usb_reset_t fos_usb_reset_poll(fos_usb_reset_state_t *state, uint32_t now_ms);
