/* The rule of fos_schedule_due.h for scheduler.nim. A file of its own because
 * a cross build copies what `{.compile.}` names and the headers it includes;
 * the firmware includes the header. */
#include "fos_schedule_due.h"

bool fos_schedule_entry_due(const fos_schedule_when_t *entries, int count, int index, int now)
{
    return fos_schedule_due(&entries[index], entries, count, sizeof(*entries), now);
}
