/*
 * A frontlit e-paper's lamp (the XTEINK X4 Pro's two LED strings, cool and
 * warm white: fos_board_extras). The frame's own settings, as Tap and click
 * sounds are: `frontlight` (0..100, 0 = off, the default) and
 * `frontlight_warmth` (0 = the cool string alone, 50 = both, the default,
 * 100 = the warm one alone), set on the frame page's Display section
 * (fos_frame_settings.c) and with the console's `set`; no plane sets them.
 * `toggleLight`, which an event map binds to a key (docs/buttons.md "The
 * light"), turns it off and on again at the level it last had
 * (`frontlight_last`).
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

/* Pure too. The level `toggleLight` goes to from `level`: off from any that
 * is on, else `last`, the one it had before. */
uint8_t fos_frontlight_toggled(uint8_t level, uint8_t last);

/* The board has a frontlight (fos_board_extras). */
bool fos_frontlight_present(void);
/* The configured level on the glass, now (unless the screen is off or locked:
 * fos_screen_lock, which calls this, and the level stays as it was set), and
 * remembered as the one to come back to when it is on. Whoever changes
 * `frontlight` calls this before saving. */
void fos_frontlight_apply(void);
/* Off when it is on, else on as it last was: at once, and saved. The level
 * it went to, -1 on a board with no light. */
int fos_frontlight_toggle(void);
/* What the two strings are driven with, out of FOS_FRONTLIGHT_DUTY_MAX (0 the
 * cool one, 1 the warm one), for the console. */
unsigned fos_frontlight_driven(int warm);
/* The screen turned on or off (fos_client.c display_power). */
void fos_frontlight_power(bool on);
/* Off and the pins held low, before a deep sleep. */
void fos_frontlight_sleep(void);
