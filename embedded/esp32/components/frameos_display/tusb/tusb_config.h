/* TinyUSB's configuration for the USB disk panel (usb_disk_panel.c): a
 * full-speed mass storage device on the ESP32-S3's OTG port, and nothing
 * else. The stack reads this file by name; CMakeLists.txt puts this folder on
 * its include path (the S3 build only). */
#pragma once

#define CFG_TUSB_MCU              OPT_MCU_ESP32S3
#define CFG_TUSB_OS               OPT_OS_FREERTOS
#define CFG_TUSB_OS_INC_PATH      freertos/
#define CFG_TUSB_RHPORT0_MODE     (OPT_MODE_DEVICE | OPT_MODE_FULL_SPEED)
#define CFG_TUSB_DEBUG            0
#define CFG_TUSB_MEM_ALIGN        __attribute__((aligned(4)))

#define CFG_TUD_ENABLED           1
#define CFG_TUD_ENDPOINT0_SIZE    64

#define CFG_TUD_CDC               0
#define CFG_TUD_MSC               1
#define CFG_TUD_HID               0
#define CFG_TUD_MIDI              0
#define CFG_TUD_VENDOR            0

/* What one READ10 / WRITE10 callback gets: 4 sectors, in internal RAM. The
 * S3's controller counts at most 127 packets of 64 bytes in a transfer, so
 * 8192 overflowed it (an interrupt storm, then the interrupt watchdog, in
 * embedded/emdx-stick); the probe ran at 4096, and 2048 keeps 2 KB of
 * internal RAM for the rest of the firmware. */
#define CFG_TUD_MSC_EP_BUFSIZE    2048
