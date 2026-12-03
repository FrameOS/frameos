#pragma once

/* What a panic leaves for the next boot (fos_panic_note.c).
 *
 * ESP-IDF's panic handler prints the crash on the chip's own consoles, UART0
 * and USB-Serial-JTAG. A board whose console is TinyUSB's CDC on the OTG
 * port (the ESP-Mosaico's ESP32-S31: its USB-C is that port and nothing
 * else) never shows it: the stack of tasks and interrupts behind that console
 * is the first thing a panic stops. And a frame in the field reboots with
 * nobody at any console. So the handler notes where it stopped in memory a
 * software reset keeps, and the next boot's wake line says it:
 *
 *   {"event":"wake","source":"esp32","cause":"panic","reason":"Load access fault",
 *    "task":"render","pc":"0x4209e3a2","trace":"0x4209e3a2 0x4209f110 ..."}
 *
 * `trace` is the backtrace on Xtensa; on RISC-V, which keeps no frame
 * pointers, the return address and then the words on the stack that point
 * into code (most of them return addresses; `addr2line` sorts them out).
 * The formatting is pure and host-tested (tests/test_fos_panic_note.c). */

#include <stddef.h>
#include <stdint.h>

#define FOS_PANIC_NOTE_TRACE 8
#define FOS_PANIC_NOTE_REASON 40
#define FOS_PANIC_NOTE_TASK 16

typedef struct {
    uint32_t magic; /* FOS_PANIC_NOTE_MAGIC when the rest was written */
    uint32_t pc;
    uint32_t trace[FOS_PANIC_NOTE_TRACE];
    uint32_t trace_len;
    char reason[FOS_PANIC_NOTE_REASON];
    char task[FOS_PANIC_NOTE_TASK];
} fos_panic_note_t;

#define FOS_PANIC_NOTE_MAGIC 0x50414e43u /* "PANC" */

/* The note as fields of a JSON object, each led by a comma (`,"reason":...`),
 * into `out` (always terminated). Nothing when the note's magic is not set.
 * The reason and the task name are escaped and cut to what the note holds. */
size_t fos_panic_note_fields(const fos_panic_note_t *note, char *out, size_t len);

/* The last panic's fields for the wake line, read once: the note is cleared,
 * so a later reset that is not a panic says nothing of it. "" when there is
 * none. Device only. */
const char *fos_panic_note_take(void);
