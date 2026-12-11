/*
 * A panel driver's run of constant sends, waits and busy waits, read from its
 * table (SEQ_* in DEV_Config.h): the same calls, in the same order, that the
 * statements it stands for made, through the driver's own functions. Built on
 * whichever target compiles the drivers (Raspberry Pi DEV_Config.c, ESP32
 * DEV_Config_esp.c), like DEV_Debug.c.
 *
 * A driver's Init is mostly such statements, each a call of five or six bytes
 * of code for the one byte it sends; as a table each is that byte. The ESP32
 * image is where that counts (docs/greenfield.md step 6.1).
 */
#include "DEV_Config.h"

void DEV_Sequence(const UBYTE *sequence, const DEV_SequenceOps *ops)
{
    const UBYTE *at = sequence;
    for (;;) {
        unsigned head = *at++;
        unsigned count;
        if (head < 0x80) {
            ops->command(*at++);
            count = head;
        } else if (head < 0xC0) {
            count = (head & 0x3F) + 1;
        } else if (head == 0xC0) {
            DEV_Delay_ms((UDOUBLE)at[0] | ((UDOUBLE)at[1] << 8));
            at += 2;
            continue;
        } else if (head == 0xC1) {
            ops->busy();
            continue;
        } else {
            return;
        }
        while (count--) ops->data(*at++);
    }
}
