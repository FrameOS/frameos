/*
 * ESP-IDF's SPI master, when there is no memory for a transfer's DMA buffer.
 *
 * Forced into spi_master.c alone (-include, the project's CMakeLists.txt). A
 * read into a buffer DMA cannot reach (PSRAM, or a length that is no multiple
 * of four) goes through a temporary one in internal RAM. When that allocation
 * is refused, setup_priv_desc cleans up with uninstall_priv_desc, which finds
 * buffer_to_rcv different from the caller's buffer because it is still NULL,
 * and copies the "received" bytes out of it: a panic at address 0, on the
 * road to returning ESP_ERR_NO_MEM (ESP-IDF 5.5.4; a reTerminal Sticky
 * reading a font off its SD card with internal RAM short, 2026-12-24).
 *
 * Here a copy from NULL copies nothing, and the caller gets its error: a
 * read off the card that failed, which every reader of one handles.
 */
#pragma once

#ifndef __ASSEMBLER__
#include <stddef.h>
#include <string.h>

/* always_inline: called from code that runs with the flash cache off. */
static inline __attribute__((always_inline)) void *fos_spi_memcpy(void *to, const void *from, size_t len)
{
    return from != NULL ? memcpy(to, from, len) : to;
}
#define memcpy(to, from, len) fos_spi_memcpy(to, from, len)
#endif
