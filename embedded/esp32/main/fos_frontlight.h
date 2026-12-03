/*
 * A frontlit e-paper's lamp (the XTEINK X4 Pro's two LED strings: cool
 * white on GPIO8, warm on GPIO9, each a PWM, high on). The frame's own
 * setting, as Tap and click sounds are: `frontlight` (0..100, 0 = off, the
 * default) and `frontlight_warmth` (0 = all cool, 100 = all warm, 50 = both),
 * set on the frame page's Display section (fos_frame_settings.c) and the
 * console; no plane sets them. Dark while the screen is turned off
 * (turnOff / toggleScreen) and in deep sleep.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Pure (main/tests/test_fos_frontlight.c). The two strings' duties, out of
 * FOS_FRONTLIGHT_DUTY_MAX, for a level and a warmth in percent: the brighter
 * string at the level, the other dimmed toward the ends of the warmth, both
 * on a square curve (the eye's, so the low steps are low). */
#define FOS_FRONTLIGHT_DUTY_MAX 1023
void fos_frontlight_duties(int level, int warmth, uint16_t *cool, uint16_t *warm);

#ifdef ESP_PLATFORM
/* The board has a frontlight (fos_board_frontlight). */
bool fos_frontlight_present(void);
/* The configured level on the glass, now (unless the screen is off). */
void fos_frontlight_apply(void);
/* The screen turned on or off (fos_client.c display_power). */
void fos_frontlight_power(bool on);
/* Off and the pins held low, before a deep sleep. */
void fos_frontlight_sleep(void);
#endif
