/* Host test for fos_usb_reset.c: cc -I.. test_fos_usb_reset.c ../fos_usb_reset.c */
#include <stdio.h>
#include <string.h>

#include "fos_usb_reset.h"

static int failures = 0;
#define CHECK(cond, msg) do { if (!(cond)) { printf("FAIL: %s\n", msg); failures++; } } while (0)

int main(void)
{
    fos_usb_reset_state_t s;

    /* A terminal opening and closing the port (both lines on, both off)
     * resets nothing. */
    memset(&s, 0, sizeof(s));
    CHECK(fos_usb_reset_lines(&s, true, true, 0) == FOS_USB_RESET_NONE, "open: both on");
    CHECK(fos_usb_reset_lines(&s, false, false, 10) == FOS_USB_RESET_NONE, "close: both off");
    CHECK(fos_usb_reset_poll(&s, 1000) == FOS_USB_RESET_NONE, "nothing to do later either");
    /* DTR alone (IO0 low) without EN having been low first resets nothing. */
    CHECK(fos_usb_reset_lines(&s, true, false, 1100) == FOS_USB_RESET_NONE, "IO0 low alone");
    CHECK(fos_usb_reset_poll(&s, 2000) == FOS_USB_RESET_NONE, "IO0 low alone, later");

    /* esptool's classic reset, one line at a time as Web Serial sets them:
     * DTR off, RTS on (EN low); 100 ms; DTR on (both on: EN up, IO0 still
     * high); RTS off (IO0 low); 50 ms; DTR off. Download mode. */
    memset(&s, 0, sizeof(s));
    CHECK(fos_usb_reset_lines(&s, false, false, 0) == FOS_USB_RESET_NONE, "DTR off");
    CHECK(fos_usb_reset_lines(&s, false, true, 1) == FOS_USB_RESET_NONE, "RTS on: EN low");
    CHECK(fos_usb_reset_poll(&s, 50) == FOS_USB_RESET_NONE, "held in reset: nothing yet");
    CHECK(fos_usb_reset_lines(&s, true, true, 101) == FOS_USB_RESET_NONE, "DTR on: EN up, IO0 high");
    CHECK(fos_usb_reset_lines(&s, true, false, 103) == FOS_USB_RESET_DOWNLOAD, "RTS off: IO0 low: download");
    CHECK(fos_usb_reset_lines(&s, false, false, 153) == FOS_USB_RESET_NONE, "DTR off after: nothing more");
    CHECK(fos_usb_reset_poll(&s, 500) == FOS_USB_RESET_NONE, "asked once");

    /* Both lines at once (pyserial's TIOCMSET): EN low straight to IO0 low. */
    memset(&s, 0, sizeof(s));
    CHECK(fos_usb_reset_lines(&s, false, true, 0) == FOS_USB_RESET_NONE, "EN low");
    CHECK(fos_usb_reset_lines(&s, true, false, 100) == FOS_USB_RESET_DOWNLOAD, "straight to IO0 low");

    /* A hard reset: RTS pulsed with DTR off. EN goes up with IO0 high, and
     * the app starts once the grace has passed. */
    memset(&s, 0, sizeof(s));
    CHECK(fos_usb_reset_lines(&s, false, true, 0) == FOS_USB_RESET_NONE, "RTS on: EN low");
    CHECK(fos_usb_reset_lines(&s, false, false, 100) == FOS_USB_RESET_NONE, "RTS off: EN up");
    CHECK(fos_usb_reset_poll(&s, 100 + FOS_USB_RESET_GRACE_MS) == FOS_USB_RESET_NONE, "within the grace");
    CHECK(fos_usb_reset_poll(&s, 101 + FOS_USB_RESET_GRACE_MS) == FOS_USB_RESET_APP, "after the grace: app");
    CHECK(fos_usb_reset_poll(&s, 1000) == FOS_USB_RESET_NONE, "app once");

    /* IO0 low only after the grace is a plain reset already decided. */
    memset(&s, 0, sizeof(s));
    fos_usb_reset_lines(&s, false, true, 0);
    fos_usb_reset_lines(&s, false, false, 10);
    CHECK(fos_usb_reset_lines(&s, true, false, 11 + FOS_USB_RESET_GRACE_MS) == FOS_USB_RESET_NONE,
          "IO0 too late is no download");
    CHECK(fos_usb_reset_poll(&s, 12 + FOS_USB_RESET_GRACE_MS) == FOS_USB_RESET_APP, "but the plain reset");

    /* EN low again within the grace starts over: no reset yet. */
    memset(&s, 0, sizeof(s));
    fos_usb_reset_lines(&s, false, true, 0);
    fos_usb_reset_lines(&s, false, false, 10);
    CHECK(fos_usb_reset_lines(&s, false, true, 20) == FOS_USB_RESET_NONE, "EN low again");
    CHECK(fos_usb_reset_poll(&s, 1000) == FOS_USB_RESET_NONE, "still held: no reset");
    CHECK(fos_usb_reset_lines(&s, true, false, 1001) == FOS_USB_RESET_DOWNLOAD, "then download");

    /* The millisecond clock wrapping inside the grace. */
    memset(&s, 0, sizeof(s));
    fos_usb_reset_lines(&s, false, true, 0xFFFFFFF0u);
    fos_usb_reset_lines(&s, true, true, 0xFFFFFFFAu);
    CHECK(fos_usb_reset_lines(&s, true, false, 4) == FOS_USB_RESET_DOWNLOAD, "wraps");

    CHECK(fos_usb_reset_lines(NULL, true, false, 0) == FOS_USB_RESET_NONE, "no state");
    CHECK(fos_usb_reset_poll(NULL, 0) == FOS_USB_RESET_NONE, "no state, poll");

    if (failures) {
        printf("%d failure(s)\n", failures);
        return 1;
    }
    printf("ok\n");
    return 0;
}
