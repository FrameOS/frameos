/* Which controller an XTEINK X4 Pro's glass has, from what two probe passes
 * read (xteink_x4pro.h; FreeInk's XteinkDetect.cpp). Pure: the host tests
 * build it as it is. */
#include "xteink_x4pro.h"

#include <string.h>

const char *fos_x4pro_panel_name(fos_x4pro_controller_t controller)
{
    switch (controller) {
    case FOS_X4PRO_UC8179:
        return "EPD_4in26_UC8179";
    case FOS_X4PRO_UC8279:
        return "EPD_4in26_UC8279";
    default:
        return "EPD_4in26";
    }
}

static bool uniform(const uint8_t ver[5])
{
    for (int i = 1; i < 5; i++) {
        if (ver[i] != ver[0]) return false;
    }
    return true;
}

static bool uc8179_id(uint8_t id)
{
    return id == 0x01 || id == 0x40;
}

static bool uc8279_id(uint8_t id)
{
    return id == 0x02 || id == 0x03 || id == 0x41 || id == 0x42 || id == 0x67 || id == 0x68 || id == 0x69;
}

bool fos_x4pro_pass_matches(const uint8_t ver[5], uint8_t flg)
{
    if (flg == 0x00 || flg == 0xFF || !(flg & 0x01)) return false;
    return !uniform(ver);
}

bool fos_x4pro_stock_id(const uint8_t ver[5])
{
    return ver[0] == 0x00 && ver[1] == 0x00 && (uc8179_id(ver[2]) || uc8279_id(ver[2]));
}

int fos_x4pro_second_reset_ms(const uint8_t ver1[5], uint8_t flg1)
{
    return fos_x4pro_pass_matches(ver1, flg1) || fos_x4pro_stock_id(ver1) ? 50 : 1;
}

fos_x4pro_controller_t fos_x4pro_verdict(const uint8_t ver1[5], uint8_t flg1, const uint8_t ver2[5],
                                         uint8_t flg2)
{
    bool agree = memcmp(ver1, ver2, 5) == 0;
    bool confirmed = agree && ((fos_x4pro_pass_matches(ver1, flg1) && fos_x4pro_pass_matches(ver2, flg2)) ||
                               fos_x4pro_stock_id(ver1));
    if (!confirmed) return FOS_X4PRO_SSD1677;
    return uc8279_id(ver2[2]) ? FOS_X4PRO_UC8279 : FOS_X4PRO_UC8179;
}
