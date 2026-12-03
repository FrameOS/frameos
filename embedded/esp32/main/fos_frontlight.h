/*
 * A frontlit e-paper's lamp (the XTEINK X4 Pro's two LED strings, cool and
 * warm white: fos_board_extras). The frame's own settings, as Tap and click
 * sounds are: `frontlight` (0..100, 0 = off, the default) and
 * `frontlight_warmth` (0 = the cool string alone, 50 = both, the default,
 * 100 = the warm one alone), set on the frame page's Display section
 * (fos_frame_settings.c) and with the console's `set`; no plane sets them.
 * Dark while the screen is turned off (turnOff / toggleScreen) and in deep
 * sleep.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Pure (main/tests/test_fos_frontlight.c). One string's duty (`warm` 0 the
 * cool string, 1 the warm one), out of FOS_FRONTLIGHT_DUTY_MAX, for a level
 * and a warmth in percent: at the level from the middle of the warmth to its
 * own end, dimmed to off toward the other end. On a square curve (the eye's,
 * so the low steps are low), never 0 for a level that is on. */
#define FOS_FRONTLIGHT_DUTY_MAX 1023
uint16_t fos_frontlight_duty(int level, int warmth, int warm);

#ifdef ESP_PLATFORM
/* The board has a frontlight (fos_board_extras). */
bool fos_frontlight_present(void);
/* The configured level on the glass, now (unless the screen is off). */
void fos_frontlight_apply(void);
/* The screen turned on or off (fos_client.c display_power). */
void fos_frontlight_power(bool on);
/* Off and the pins held low, before a deep sleep. */
void fos_frontlight_sleep(void);
#endif
