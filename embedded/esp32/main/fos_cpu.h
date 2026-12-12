#pragma once

/* The CPU clock. `fos_cpu_set_mhz` picks what code runs at (160 or 240 MHz on
 * the S3) and `fos_cpu_set_idle_mhz` what the chip waits at: 80, or the same as
 * it runs at (docs/idle-power.md). ESP-IDF's power management moves between
 * the two whenever both cores have nothing to run and back at the next
 * interrupt, so no code ever runs at the waiting clock. All three divide the
 * same 480 MHz PLL, so the PSRAM, flash and APB clocks do not move. */
void fos_cpu_set_mhz(int mhz);
void fos_cpu_set_idle_mhz(int mhz);
int fos_cpu_mhz(void);
