/* The POSIX TZ rule of a zone's changes: fos_tz_rule.h. */
#include "fos_tz_rule.h"

#include <math.h>

typedef struct {
    char *at;
    int room; /* characters still taken, the NUL not among them */
} out_t;

static void put(out_t *o, char c)
{
    if (o->room > 0) {
        *o->at++ = c;
        o->room--;
    }
}

/* `before` unless it is 0, then a number in decimal, with zeros before it up
 * to `width` digits. */
static void put_number(out_t *o, char before, uint32_t n, int width)
{
    char digits[10];
    int count = 0;
    if (before) put(o, before);
    do {
        digits[count++] = (char)('0' + n % 10);
        n /= 10;
    } while (n);
    while (width-- > count) put(o, '0');
    while (count) put(o, digits[--count]);
}

/* An offset's seconds without their sign; 0 for the one offset that has none
 * in 32 bits. */
static int magnitude(int32_t offset, uint32_t *total)
{
    *total = offset < 0 ? 0u - (uint32_t)offset : (uint32_t)offset;
    return offset != INT32_MIN;
}

/* What the zone is called: POSIX wants three letters or more, or a name in
 * angle brackets. chrono's names are abbreviations ("CET") or numbers
 * ("+04"), so anything else is the offset, quoted. */
static int abbreviation(out_t *o, const fos_tz_change_t *c)
{
    int letters = c->name_len >= 3;
    for (ptrdiff_t i = 0; i < c->name_len; i++)
        if ((unsigned char)((c->name[i] | 0x20) - 'a') >= 26) letters = 0;
    if (letters) {
        for (ptrdiff_t i = 0; i < c->name_len; i++) put(o, c->name[i]);
        return 1;
    }
    uint32_t total;
    if (!magnitude(c->offset, &total)) return 0;
    total /= 60;
    put(o, '<');
    put_number(o, c->offset < 0 ? '-' : '+', total / 60, 2);
    if (total % 60) put_number(o, 0, total % 60, 2);
    put(o, '>');
    return 1;
}

/* POSIX offsets are positive to the west: UTC+1 is "-1". */
static int offset_of(out_t *o, int32_t offset)
{
    uint32_t total;
    if (!magnitude(offset, &total)) return 0;
    put_number(o, offset > 0 ? '-' : 0, total / 3600, 1);
    uint32_t minutes = total % 3600 / 60;
    if (minutes) put_number(o, ':', minutes, 2);
    return 1;
}

/*
 * ",Mm.w.d/h" for a change, on the wall clock in force before it, as POSIX
 * wants it. Week 5 is the month's last, which "the last Sunday" needs.
 *
 * The date is the one chrono's `calendar` gives that time, its oddities
 * with it: the first steps are its operations on doubles (a time a hair
 * under midnight can be the next day's 23:59 there), a time before 1970 is
 * counted from the year 0 as if that were 1970, and one before the year 0
 * is the month 0. From the day number on the values are whole, none below
 * zero and none near 32 bits. 0 outside the times that holds for.
 */
static int rule_date(out_t *o, double local)
{
    uint32_t month = 0, week = 5, weekday = 2, hour = 0, minute = 0;
    double tss = local;
    int before = local < 0;
    if (before) tss += 62167132800.0; /* the seconds from the year 0 to 1970 */
    if (!(tss < 8640000000000.0)) return 0;
    if (tss >= 0) {
        /* None is below zero, so a conversion's cut is chrono's floor. */
        double s = fmod(tss, 86400.0);
        uint32_t days = (uint32_t)(tss / 86400.0);
        hour = (uint32_t)(s / 3600.0);
        minute = (uint32_t)(s / 60.0) % 60;

        uint32_t x = (days * 4 + 102032) / 146097 + 15;
        uint32_t b = days + 2442113 + x - x / 4;
        uint32_t c = (b * 20 - 2442) / 7305;
        uint32_t d = b - 365 * c - c / 4;
        uint32_t e = d * 1000 / 30601;
        uint32_t day = d - e * 30 - e * 601 / 1000;
        month = e < 14 ? e - 1 : e - 13;
        /* The year may be below zero: before 1970 it is 1970 less. */
        int32_t year = (int32_t)c - (e < 14 ? 4716 : 4715) - (before ? 1970 : 0);

        /* chrono's `weekday` (Monday 0, so one more for POSIX) and
         * `daysInMonth`. */
        uint32_t a = (14 - month) / 12;
        uint32_t y = (uint32_t)(year + 4800) - a;
        weekday = (day + (153 * (month + 12 * a - 3) + 2) / 5 + 365 * y + y / 4 - y / 100 + y / 400 - 32044) % 7;
        uint32_t in_month = 30 + ((month + (month >> 3)) & 1);
        if (month == 2) in_month = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) ? 29 : 28;
        if (day + 7 <= in_month) week = (day - 1) / 7 + 1;
    }
    put(o, ',');
    put_number(o, 'M', month, 1);
    put_number(o, '.', week, 1);
    put_number(o, '.', weekday, 1); /* Sunday 0 */
    if (hour != 2 || minute != 0) {
        put_number(o, '/', hour, 1);
        if (minute != 0) put_number(o, ':', minute, 2);
    }
    return 1;
}

void fos_tz_posix_rule(const fos_tz_change_t *changes, int count, char rule[FOS_TZ_RULE_MAX])
{
    out_t o = {rule, FOS_TZ_RULE_MAX - 1};
    const fos_tz_change_t *now = &changes[0], *next = &changes[1], *after = &changes[2];
    const fos_tz_change_t *std = now, *dst = 0;
    double std_start = 0, dst_start = 0;
    /* The next two changes say whether the zone goes back and forth. */
    if (count >= 3 && after->offset == now->offset && next->offset != now->offset &&
        !(next->start - now->start > 370 * 86400.0)) {
        /* Standard time is the smaller offset. It resumes at `after`. */
        dst = next;
        std_start = after->start;
        dst_start = next->start;
        if (now->offset > next->offset) {
            std = next;
            dst = now;
            std_start = next->start;
            dst_start = after->start;
        }
    }
    int said = count >= 1 && abbreviation(&o, std) && offset_of(&o, std->offset);
    if (said && dst) {
        /* Daylight time an hour ahead is what POSIX takes it for. It starts
         * on standard time's clock and ends on its own. */
        int64_t ahead = (int64_t)dst->offset - std->offset;
        said = abbreviation(&o, dst) && ahead <= INT32_MAX && (ahead == 3600 || offset_of(&o, dst->offset)) &&
               rule_date(&o, dst_start + (double)std->offset) && rule_date(&o, std_start + (double)dst->offset);
    }
    *o.at = 0;
    if (!said) rule[0] = 0;
}
