/*
 * A frontlit e-paper's lamp (the XTEINK X4 Pro's two LED strings, cool and
 * warm white, lit together: fos_board_extras). The frame's own setting, as
 * Tap and click sounds are: `frontlight` (0..100, 0 = off, the default), set
 * on the frame page's Display section (fos_frame_settings.c) and with the
 * console's `set frontlight`; no plane sets it. Dark while the screen is
 * turned off (turnOff / toggleScreen) and in deep sleep.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Pure (main/tests/test_fos_frontlight.c). A level in percent as a duty out
 * of FOS_FRONTLIGHT_DUTY_MAX: on a square curve (the eye's, so the low steps
 * are low), never 0 for a level that is on. */
#define FOS_FRONTLIGHT_DUTY_MAX 1023
uint16_t fos_frontlight_duty(int level);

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
