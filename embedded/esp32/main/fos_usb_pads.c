#include "fos_usb_pads.h"

#include "sdkconfig.h"
#if CONFIG_IDF_TARGET_ESP32S3 || CONFIG_IDF_TARGET_ESP32S31
#include "hal/usb_serial_jtag_ll.h"
#define FOS_USB_PADS 1
#else
#define FOS_USB_PADS 0
#endif

/* The USB-Serial/JTAG D-/D+ pads: GPIO19/20 on the ESP32-S3, GPIO33/34 on
 * the ESP32-S31 (whose USB-C on the ESP-Mosaico is the USB OTG port, on pads
 * of its own). */
#if CONFIG_IDF_TARGET_ESP32S31
#define FOS_USB_PAD_D_MINUS 33
#define FOS_USB_PAD_D_PLUS 34
#else
#define FOS_USB_PAD_D_MINUS 19
#define FOS_USB_PAD_D_PLUS 20
#endif

static bool s_claimed = false;

void fos_usb_pads_claim(int pin_a, int pin_b)
{
#if FOS_USB_PADS
    if (pin_a != FOS_USB_PAD_D_MINUS && pin_a != FOS_USB_PAD_D_PLUS &&
        pin_b != FOS_USB_PAD_D_MINUS && pin_b != FOS_USB_PAD_D_PLUS) {
        return;
    }
    /* Detach the PHY once, before the bus or the PDM line comes up: with the
     * PHY still on the pads the peripheral reads the PHY, not the chip. */
    usb_serial_jtag_ll_phy_enable_pad(false);
    s_claimed = true;
#else
    /* No native USB pads on this chip (the C3): nothing to claim. */
    (void)pin_a;
    (void)pin_b;
#endif
}

bool fos_usb_pads_claimed(void)
{
    return s_claimed;
}
