#include "fos_usb_reset.h"

#include <stddef.h>

fos_usb_reset_t fos_usb_reset_lines(fos_usb_reset_state_t *state, bool dtr, bool rts, uint32_t now_ms)
{
    if (!state) return FOS_USB_RESET_NONE;
    bool en_low = rts && !dtr;
    bool io0_low = dtr && !rts;
    if (en_low) {
        /* Held in reset: whatever was on its way up starts over. */
        state->en_low = true;
        state->releasing = false;
        return FOS_USB_RESET_NONE;
    }
    if (state->en_low) {
        state->en_low = false;
        state->releasing = true;
        state->released_ms = now_ms;
    }
    if (state->releasing && io0_low && now_ms - state->released_ms <= FOS_USB_RESET_GRACE_MS) {
        state->releasing = false;
        return FOS_USB_RESET_DOWNLOAD;
    }
    return FOS_USB_RESET_NONE;
}

fos_usb_reset_t fos_usb_reset_poll(fos_usb_reset_state_t *state, uint32_t now_ms)
{
    if (!state || !state->releasing) return FOS_USB_RESET_NONE;
    if (now_ms - state->released_ms <= FOS_USB_RESET_GRACE_MS) return FOS_USB_RESET_NONE;
    state->releasing = false;
    return FOS_USB_RESET_APP;
}
