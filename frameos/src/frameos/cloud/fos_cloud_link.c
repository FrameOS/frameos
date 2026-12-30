/* The rules of fos_cloud_link.h for cloud/link_rules.nim. A file of its own
 * because a cross build of the runtime copies what `{.compile.}` names and
 * the headers those files include, and no other file the runtime compiles
 * includes this header (schedule/fos_schedule_due.c is there for the same
 * reason). The firmware includes the header and does not list this file. */
#include "fos_cloud_link.h"

/* What link_rules.nim says again in Nim, held to the header where a C
 * compiler can see both. */
_Static_assert(FOS_CLOUD_ANSWER_OK == 0 && FOS_CLOUD_ANSWER_AGAIN == 1 &&
               FOS_CLOUD_ANSWER_REFUSED == 2, "ProviderAnswer's order is fos_cloud_answer_t's");
