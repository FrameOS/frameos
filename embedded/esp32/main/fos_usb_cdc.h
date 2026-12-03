/*
 * The console over the ESP32-S31's USB OTG port: a CDC-ACM device (TinyUSB,
 * espressif/esp_tinyusb). On the ESP-Mosaico the USB-C socket is that port,
 * not USB-Serial/JTAG and not a USB-UART bridge, so without it the board's
 * one cable would carry nothing of the console: no `usb_api`, no setup over
 * USB, no logs.
 *
 * It is the console's third channel (fos_console.c): commands read from it
 * the way they are from the UART, and everything written to stdout and
 * stderr is mirrored to it (a stdio VFS over IDF's /dev/console, LF sent as
 * CRLF as the other channels send it). A host that does not read only costs
 * the first write that finds the port full a short wait; until there is room
 * again the rest is dropped.
 *
 * Its control lines reset the chip as a USB-UART bridge's auto-reset circuit
 * would (fos_usb_reset.h), so esptool and the browser flashers start the ROM's
 * download mode on it by themselves. The ROM's download port is the OTG port
 * too, under the ROM's own USB identity: a host sees another device come back
 * (the flashers ask for the port again).
 *
 * Built for the S31 alone; the S3 and the C3 keep their consoles.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "sdkconfig.h"

#if CONFIG_IDF_TARGET_ESP32S31
#define FOS_USB_CDC 1
#else
#define FOS_USB_CDC 0
#endif

#if FOS_USB_CDC
#include "esp_err.h"
#include "freertos/FreeRTOS.h"

/* TinyUSB's task, and the core every reader of the port runs on, below that
 * priority. TinyUSB lets an OUT endpoint go (busy and claimed cleared) before
 * the packet it took is copied out of the endpoint's buffer, and a read
 * (tud_cdc_n_read) arms the endpoint again itself: from the other core, or
 * from a task above TinyUSB's, it aimed the next packet at that buffer before
 * the copy, and a usb_api payload lost one packet and had the next twice (4
 * in 20 uploads of 363 KB on the ESP-Mosaico, 2026-12-03). On one core and
 * below it, a reader never runs inside that window. Core 0: the render task
 * holds core 1 on an LCD. */
#define FOS_USB_CDC_CORE 0
#define FOS_USB_CDC_TASK_PRIORITY 7

/* The USB device, the CDC-ACM interface and the stdout mirror: early in
 * app_main, and again from the console's start, where it does nothing. */
esp_err_t fos_usb_cdc_start(void);

/* Up to len bytes the host sent, waiting at most ticks for the first;
 * returns the count, 0 on timeout, -1 before fos_usb_cdc_start. The console's
 * first call opens the port's input: what came before it was dropped. */
int fos_usb_cdc_read(uint8_t *buf, size_t len, TickType_t ticks);
#endif
