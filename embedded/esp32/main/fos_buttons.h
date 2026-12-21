/*
 * ESP32 GPIO buttons. Buttons are active-low inputs with internal pull-ups and
 * emit the same "gpio" edges as the Linux gpioButton driver; the dispatcher
 * makes the "button" press, double press or long press out of them.
 *
 * Deep sleep: every registered button that sits on a wake-capable pad (an
 * RTC IO on the S3, GPIO0-5 on the C3) is armed as a wake source right
 * before esp_deep_sleep, so a press brings the frame back early — the scene
 * gets the press as a normal "gpio" / "button" pair on the first pass and the panel
 * refreshes, instead of the frame waiting out its timer. The pure pin
 * arithmetic is in fos_wake.h; this module owns the esp_sleep calls.
 *
 * Feedback, when the config has a buzzer (fos_buzzer.h, `buzzer_pin`): a
 * registered press sounds it until its release, at most a second, and a
 * press that woke the chip chirps it at boot. A press the queue has no room
 * for (it holds 32 press/release pairs while a render keeps the render task
 * busy) is dropped, and gets a lower buzz instead.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

esp_err_t fos_buttons_start(void);
void fos_buttons_process_events(void);

/* Call once, early in boot: if this boot is a deep-sleep wake caused by a
 * registered button, click and remember which, so the button task's first
 * look can queue that press's `down` (and its `up`, when the key is already
 * released) like any other press's. */
void fos_buttons_wake_boot(void);
/* True when this boot was a button wake; fills the pin and label (either
 * may be NULL). Stays true for the whole boot — the render loop reads it once
 * to turn its first pass into a render instead of a command check-in. */
bool fos_buttons_woke_by_button(int *pin, char *label, size_t label_len);
/* The raw GPIO mask the deep-sleep wake reported (0 when no button woke the
 * chip). Logged with the wake so a label dispute can be settled from the
 * log: the mask says which pad went low, the preset says what it is called. */
uint64_t fos_buttons_wake_mask(void);
/* True while a press (or release) sits in the queue unprocessed: the render
 * task drains it at the start of a pass and in its idle wait, so a battery
 * frame about to deep-sleep right after a render asks this first. */
bool fos_buttons_pending(void);
/* The board has keys configured (the input hold is for it too). */
bool fos_buttons_present(void);

/* Whether the screen is locked (docs/buttons.md "The screen lock"): no voice
 * chat starts while it is, an e-paper's own light is out (fos_frontlight.c)
 * and the frame sleeps whatever is pressed (fos_client.c). The runtime's
 * dispatcher says so the moment it locks or unlocks (embedded_runtime.nim),
 * with what a deep sleep keeps of the lock: `wakes`, the labels of the keys
 * it was locked with, joined by `+` as its rule names them ("" when anything
 * at the frame may wake it: fos_buttons_arm_wake arms those keys alone, while
 * one of them can be armed), and `rule`, the rule of the frame's event map it
 * was locked by (-1 for none). */
extern bool fos_screen_locked;
void fos_screen_lock(bool locked, const char *wakes, int rule);
/* The chip woke from a deep sleep it went into locked: with `rule` as it was
 * said then, for the runtime to lock again by (frameos_nim_restore_lock).
 * False after any other reset: a restart unlocks. */
bool fos_screen_lock_kept(int *rule);
/* A key is down or a short press is inside its double-press window: the
 * dispatcher still has a `press`, `doublePress` or `longPress` to deliver.
 * The render task waits in short slices while this holds, and a deep sleep
 * waits for it to end, so the decision is delivered and not lost. */
bool fos_buttons_busy(void);
/* When the newest key edge the render task took was made (esp_timer us; 0:
 * none yet): a render a key asked for on a slow panel waits for the keys to
 * be quiet (fos_key_gather_goes_on). Render task. */
int64_t fos_buttons_last_edge_us(void);
/* Arm the registered buttons as deep-sleep wake sources. `*armed_mask`
 * (may be NULL) receives the GPIO bit mask actually armed — 0 when no
 * button can wake this chip, or every key is currently held. Call right
 * before esp_deep_sleep; the timer wake is armed separately by
 * esp_deep_sleep itself and both sources stay active. */
esp_err_t fos_buttons_arm_wake(uint64_t *armed_mask);
/* Can a press on this GPIO wake the chip from deep sleep? (console `buttons`) */
bool fos_buttons_pin_can_wake(int pin);
/* A key whose pin is also an ADC input: the PicPak's one key is GPIO2, which
 * is its battery divider's ADC1_CH2 too. The battery read borrows the pin
 * (fos_battery.c): lent, the key keeps the level it had and makes no edge,
 * and the pad is the caller's to make analog; given back, it is the key's
 * input with its pull again, and the key is read once it has settled. Lend
 * returns false (and lends nothing) when no key of this board listens on the
 * pin. Not from the buttons task. */
bool fos_buttons_lend_pin(int pin);
void fos_buttons_return_pin(int pin);
