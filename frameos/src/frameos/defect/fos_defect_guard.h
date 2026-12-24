/*
 * Where a Defect is caught on a build that jumps (frameos/defect_guard.nim).
 * One stack of guards: the Nim runtime is one task's at a time.
 */
#pragma once

/* `run(env)`, and the Defect that ended it (a Nim `ref Exception`), or NULL
 * when it came back by itself. */
void *fos_guard(void (*run)(void *env), void *env);

/* To the innermost guard with `defect`; returns where there is none. */
void fos_guard_throw(void *defect);

/* A longer jump went past the guards (an out-of-memory abort): none stands. */
void fos_guard_forget(void);

/* A Defect no guard waits for, before Nim ends the program: the firmware's
 * jumps to its entry's own guard (frameos_nim_glue.c). */
void fos_nim_fatal_defect(const char *name, const char *msg);
