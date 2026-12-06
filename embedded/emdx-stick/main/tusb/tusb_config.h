#pragma once

#define CFG_TUSB_OS               OPT_OS_FREERTOS
#define CFG_TUSB_OS_INC_PATH      freertos/
#define CFG_TUSB_RHPORT0_MODE     (OPT_MODE_DEVICE | OPT_MODE_FULL_SPEED)
#define CFG_TUSB_DEBUG            0
#define CFG_TUSB_MEM_ALIGN        __attribute__((aligned(4)))

#define CFG_TUD_ENABLED           1
#define CFG_TUD_ENDPOINT0_SIZE    64

#define CFG_TUD_CDC               1
#define CFG_TUD_MSC               1
#define CFG_TUD_HID               0
#define CFG_TUD_MIDI              0
#define CFG_TUD_VENDOR            0

#define CFG_TUD_CDC_RX_BUFSIZE    512
#define CFG_TUD_CDC_TX_BUFSIZE    4096
#define CFG_TUD_CDC_EP_BUFSIZE    64

/* What a READ10 / WRITE10 callback gets at a time: 8 sectors. The S3's
 * controller counts at most 127 packets of 64 bytes in one transfer: 8192
 * bytes overflowed it and the IN interrupt never cleared (a storm, then the
 * interrupt watchdog). */
#define CFG_TUD_MSC_EP_BUFSIZE    4096
