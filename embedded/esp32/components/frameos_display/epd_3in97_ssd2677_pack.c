/* The SSD2677's verdict, waveforms and pixel stream (epd_3in97_ssd2677.h).
 * Pure: the host tests build it as it is. */
#include "epd_3in97_ssd2677.h"

bool fos_ssd2677_answered(const uint8_t *rev, int len)
{
    return len > 0 && rev[0] == FOS_SSD2677_ID;
}

bool fos_ssd2677_verdict(const uint8_t *rev, int len, int busy_idle)
{
    /* The register's answer is the stronger witness: noise does not read
     * 07. Without it the line BUSY rests at decides, as ESPHome's and
     * SolarOS's Sticky drivers do: the SSD2677 holds it high when idle (its
     * busy is low), the SSD1677 low. A line nobody drives decides nothing. */
    if (fos_ssd2677_answered(rev, len)) return true;
    return busy_idle == 1;
}

uint8_t fos_ssd2677_waveform(int celsius, bool partial)
{
    /* Seeed's sample code for this panel ("3D97 V2"): EPD_Slow_Display_1BIT
     * and dis_partial_img. */
    static const uint8_t full[4] = {0xE8, 0xEB, 0xEE, 0xF1};
    static const uint8_t quick[4] = {0x08, 0x0F, 0x19, 0x23};
    int step = celsius <= 10 ? 0 : celsius <= 20 ? 1 : celsius <= 30 ? 2 : 3;
    return partial ? quick[step] : full[step];
}

uint8_t fos_ssd2677_frame_rate(bool partial)
{
    /* The datasheet (rev 1.0, p. 20): 1 to 5 are a fixed 25, 50, 65, 75 and
     * 85 Hz, 8 the factory's own rate. SolarOS (nilseuropa/solar_os) runs its
     * fast partials at 85 Hz on the factory waveform and leaves full
     * refreshes alone; on a Sticky a partial took 364 ms instead of 413. */
    return partial ? 0x05 : 0x08;
}

/* Each bit of `b` on the even bit of its pair: bit 7 to bit 14, bit 0 to
 * bit 0. */
static uint16_t spread(uint8_t b)
{
    uint16_t x = b;
    x = (uint16_t)((x | (x << 4)) & 0x0F0F);
    x = (uint16_t)((x | (x << 2)) & 0x3333);
    x = (uint16_t)((x | (x << 1)) & 0x5555);
    return x;
}

void fos_ssd2677_pack_row(const uint8_t *now, const uint8_t *before, uint8_t *out, size_t bytes)
{
    for (size_t i = 0; i < bytes; i++) {
        uint16_t pairs = (uint16_t)((spread(before ? before[i] : now[i]) << 1) | spread(now[i]));
        out[2 * i] = (uint8_t)(pairs >> 8);
        out[2 * i + 1] = (uint8_t)pairs;
    }
}
