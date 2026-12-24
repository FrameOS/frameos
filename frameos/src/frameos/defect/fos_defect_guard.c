#include "fos_defect_guard.h"

#include <setjmp.h>
#include <stddef.h>

typedef struct guard {
    jmp_buf at;
    struct guard *up;
} guard_t;

static guard_t *s_top;
static void *s_caught;

void *fos_guard(void (*run)(void *env), void *env)
{
    guard_t here;
    void *defect = NULL;
    here.up = s_top;
    s_top = &here;
    if (setjmp(here.at) == 0) {
        run(env);
    } else {
        defect = s_caught;
        s_caught = NULL;
    }
    s_top = here.up;
    return defect;
}

void fos_guard_throw(void *defect)
{
    if (s_top == NULL) return;
    s_caught = defect;
    longjmp(s_top->at, 1);
}

void fos_guard_forget(void)
{
    s_top = NULL;
}

__attribute__((weak)) void fos_nim_fatal_defect(const char *name, const char *msg)
{
    (void)name;
    (void)msg;
}
