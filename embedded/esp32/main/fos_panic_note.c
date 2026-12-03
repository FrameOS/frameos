/* See fos_panic_note.h. The formatting is pure (host test:
 * tests/test_fos_panic_note.c); the handler and the note are the device's. */
#include "fos_panic_note.h"

#include <stdio.h>
#include <string.h>

#include "fos_json_guard.h"

size_t fos_panic_note_fields(const fos_panic_note_t *note, char *out, size_t len)
{
    if (!out || len == 0) return 0;
    out[0] = '\0';
    if (!note || note->magic != FOS_PANIC_NOTE_MAGIC) return 0;
    /* Cut to what the note holds whatever wrote it: RTC memory a reset kept. */
    char reason[FOS_PANIC_NOTE_REASON], task[FOS_PANIC_NOTE_TASK];
    char reason_esc[FOS_PANIC_NOTE_REASON * 2], task_esc[FOS_PANIC_NOTE_TASK * 2];
    memcpy(reason, note->reason, sizeof(reason));
    reason[sizeof(reason) - 1] = '\0';
    memcpy(task, note->task, sizeof(task));
    task[sizeof(task) - 1] = '\0';
    fos_json_escape(reason, reason_esc, sizeof(reason_esc));
    fos_json_escape(task, task_esc, sizeof(task_esc));
    int used = snprintf(out, len, ",\"reason\":\"%s\",\"task\":\"%s\",\"pc\":\"0x%08lx\",\"trace\":\"",
                        reason_esc, task_esc, (unsigned long)note->pc);
    if (used < 0 || (size_t)used >= len) {
        out[0] = '\0';
        return 0;
    }
    uint32_t n = note->trace_len < FOS_PANIC_NOTE_TRACE ? note->trace_len : FOS_PANIC_NOTE_TRACE;
    for (uint32_t i = 0; i < n; i++) {
        int w = snprintf(out + used, len - (size_t)used, i ? " 0x%08lx" : "0x%08lx",
                         (unsigned long)note->trace[i]);
        if (w < 0 || (size_t)(used + w) + 2 >= len) break; /* room for the closing quote */
        used += w;
    }
    out[used++] = '"';
    out[used] = '\0';
    return (size_t)used;
}

#ifdef ESP_PLATFORM
#include "esp_attr.h"
#include "esp_memory_utils.h"
#include "esp_private/panic_internal.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#if CONFIG_IDF_TARGET_ARCH_XTENSA
#include "esp_cpu_utils.h"
#include "esp_debug_helpers.h"
#include "xtensa_context.h"
#else
#include "riscv/rvruntime-frames.h"
#include "soc/soc.h"
#endif

/* Kept by a software reset, the panic's included (not by a power cycle). */
RTC_NOINIT_ATTR static fos_panic_note_t s_note;

static void note_text(char *dst, size_t len, const char *src)
{
    size_t i = 0;
    /* Only text in memory a panic can read: the handler prints the same. */
    if (src && (esp_ptr_in_dram(src) || esp_ptr_in_drom(src) || esp_ptr_external_ram(src))) {
        for (; i + 1 < len && src[i]; i++) dst[i] = src[i];
    }
    dst[i] = '\0';
}

static void note_pc(uint32_t pc)
{
    if (s_note.trace_len < FOS_PANIC_NOTE_TRACE) s_note.trace[s_note.trace_len++] = pc;
}

void __real_esp_panic_handler(panic_info_t *info);

/* Linked in place of IDF's handler (-Wl,--wrap, main/CMakeLists.txt): notes
 * the panic, then hands it on. One note a boot, the first panic's: a panic
 * inside the handler would write over what explains it. */
void __wrap_esp_panic_handler(panic_info_t *info)
{
    if (info && s_note.magic != FOS_PANIC_NOTE_MAGIC) {
        s_note.trace_len = 0;
        note_text(s_note.reason, sizeof(s_note.reason), info->reason);
        TaskHandle_t task = xTaskGetCurrentTaskHandleForCore(info->core);
        note_text(s_note.task, sizeof(s_note.task), task ? pcTaskGetName(task) : NULL);
        s_note.pc = (uint32_t)(uintptr_t)info->addr;
#if CONFIG_IDF_TARGET_ARCH_XTENSA
        const XtExcFrame *frame = (const XtExcFrame *)info->frame;
        if (frame) {
            esp_backtrace_frame_t walk = {.pc = frame->pc, .sp = frame->a1, .next_pc = frame->a0,
                                          .exc_frame = frame};
            note_pc(esp_cpu_process_stack_pc(walk.pc));
            while (s_note.trace_len < FOS_PANIC_NOTE_TRACE && walk.next_pc != 0 &&
                   esp_backtrace_get_next_frame(&walk)) {
                note_pc(esp_cpu_process_stack_pc(walk.pc));
            }
        }
#else
        const RvExcFrame *frame = (const RvExcFrame *)info->frame;
        if (frame) {
            s_note.pc = frame->mepc;
            note_pc(frame->ra);
            /* No frame pointers: the words on the stack that point into the
             * code in flash (esp_ptr_executable takes in all of internal RAM
             * and PSRAM, where a RISC-V chip's stacks and data are too). */
            const uint32_t *sp = (const uint32_t *)frame->sp;
            for (int i = 0; i < 256 && s_note.trace_len < FOS_PANIC_NOTE_TRACE; i++) {
                if (!esp_ptr_in_dram(sp + i) && !esp_ptr_external_ram(sp + i)) break;
                uint32_t word = sp[i];
                if (word != frame->ra && word >= SOC_IROM_LOW && word < SOC_IROM_HIGH && !(word & 1)) note_pc(word);
            }
        }
#endif
        s_note.magic = FOS_PANIC_NOTE_MAGIC;
    }
    __real_esp_panic_handler(info);
}

const char *fos_panic_note_take(void)
{
    static char fields[FOS_PANIC_NOTE_REASON * 2 + FOS_PANIC_NOTE_TASK * 2 + 64 + FOS_PANIC_NOTE_TRACE * 11];
    fos_panic_note_fields(&s_note, fields, sizeof(fields));
    s_note.magic = 0;
    return fields;
}
#endif
