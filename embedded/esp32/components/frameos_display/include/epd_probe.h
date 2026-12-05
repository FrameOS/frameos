/*
 * A panel controller asked what it is before the SPI bus owns its pins: a
 * three-wire read bit-banged on the panel's own data line (D/C low for the
 * command, high for the answer, the line let go and pulled up). The XTEINK
 * X4 Pro asks its glass which of three controllers a batch has
 * (xteink_x4pro.c), the reTerminal Sticky which of two
 * (epd_3in97_ssd2677.c).
 */
#pragma once

#include <stdint.h>

typedef struct {
    int sck, mosi, cs, dc, rst, busy;
} fos_epd_probe_pins_t;

/* The pins as outputs, the panel deselected (CS high, SCK, D/C and the data
 * line low), BUSY an input. */
void fos_epd_probe_take(const fos_epd_probe_pins_t *p);
/* A reset holding RST low `low_ms` (RST high 2 ms first). */
void fos_epd_probe_reset(const fos_epd_probe_pins_t *p, int low_ms);
/* `command`, then `len` bytes of its answer, under one chip select. */
void fos_epd_probe_read(const fos_epd_probe_pins_t *p, uint8_t command, uint8_t *out, int len);
void fos_epd_probe_wait_ms(int ms);
/* The pins let go, CS pulled up: the panel stays deselected until the SPI
 * bus has it. */
void fos_epd_probe_release(const fos_epd_probe_pins_t *p);
