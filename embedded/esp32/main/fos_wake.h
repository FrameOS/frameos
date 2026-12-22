/*
 * Deep-sleep wakes: the pure decisions behind "a press on any registered
 * GPIO button wakes the frame" and "a wake_schedule frame wakes on the local
 * clock's interval boundary". No IDF here — fos_buttons.c and fos_client.c
 * wrap these with the chip's RTC-IO facts, the clock and the esp_sleep
 * calls, and main/tests/test_fos_wake.c argues with them on a laptop.
 *
 * Both routines speak in GPIO bit masks (bit N = GPIO N), the shape
 * esp_sleep_enable_ext1_wakeup / esp_deep_sleep_enable_gpio_wakeup and their
 * wakeup-status readers use, so nothing gets translated twice.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Which of the configured button pins can be armed as deep-sleep wake
 * sources. `valid_mask` is the chip's wake-capable pin set (RTC IOs on the
 * S3, GPIO0-5 on the C3); `held_mask` names pins that currently read low —
 * arming one of those would wake the chip the instant it sleeps, so they sit
 * this sleep out. Pins outside 0..63, outside `valid_mask`, or held are
 * reported in `*skipped_mask` (may be NULL). Returns the mask to arm; 0 when
 * nothing can wake the frame. */
uint64_t fos_wake_button_mask(const int *pins, size_t count, uint64_t valid_mask,
                              uint64_t held_mask, uint64_t *skipped_mask);

/* A frame that sleeps locked wakes for the keys that unlock it alone
 * (docs/buttons.md "The screen lock"): of the pins that can be armed
 * (`*armed`, fos_wake_button_mask's), those in `lock_keys` (0 when the lock
 * names none: anything may wake it). False when none of them can be armed,
 * held down as it goes to sleep (a frame squeezed in a bag) or on no wake
 * pin: `*armed` stays, and the frame is armed as an unlocked one is, its
 * glass too, or nothing but its timer would end the sleep. */
bool fos_wake_locked_keys(uint64_t *armed, uint64_t lock_keys);

/* The ESP32-S3 pads that may run on VDD_SPI, the flash's supply, which a
 * deep sleep switches off unless the firmware keeps it (IDF's deep sleep
 * powers the domain down whatever esp_sleep_pd_config asked; fos_touch.c
 * wraps rtc_sleep_init to keep it): the flash and PSRAM lines GPIO26-37,
 * and GPIO47/48 (SPICLK_P/N; the datasheet's "VDD_SPI/VDD3P3_CPU"). A pad
 * with no supply holds no level, gpio_hold_en or not. */
#define FOS_WAKE_S3_VDD_SPI_PADS ((0xFFFULL << 26) | (3ULL << 47))

/* A touch controller wakes the chip only while it stays powered and out of
 * reset through the sleep, so its reset and supply lines (`rst`, `en`; -1 =
 * not wired) are held, and a held line keeps its level only while its pad
 * keeps its supply. The reTerminal E1003's GT911 resets on GPIO48, a
 * VDD_SPI pad: with the domain off as IDF leaves it, the reset fell as the
 * chip slept, the controller let go of its interrupt line, the pad's
 * pull-down took the line low and the frame woke at once with nobody at it;
 * with the line pulled up instead it slept, and its GT911 came back at 0x14,
 * the address the chip takes when its reset rises over a high line
 * (2026-11-24). Such a controller wakes the frame only with VDD_SPI kept up
 * through the sleep (the flash and PSRAM stay powered: tens of µA beside the
 * controller's few mA). */
typedef enum {
    FOS_WAKE_TOUCH_NONE = 0,     /* a line past GPIO63: no pad to hold, no touch wake */
    FOS_WAKE_TOUCH_HELD = 1,     /* both lines on pads deep sleep keeps powered */
    FOS_WAKE_TOUCH_VDD_SPI = 2,  /* a line on a VDD_SPI pad: wakes if the sleep keeps VDD_SPI */
} fos_wake_touch_t;
fos_wake_touch_t fos_wake_touch_plan(int rst, int en, uint64_t vdd_spi_mask);

/* Map a wakeup-status mask (the pins the RTC controller latched as the wake
 * cause) back to the configured button it belongs to. Returns the index into
 * `pins` of the lowest-numbered matching button, or -1 when none of the
 * latched pins is a configured button (a stale status, or a pin some other
 * subsystem armed). */
int fos_wake_button_index(const int *pins, size_t count, uint64_t status_mask);

/* The button task stamps every edge with the low 32 bits of its clock (ms
 * since boot, esp_timer) to keep the queue item small; the render task widens
 * the stamp back when it drains the queue, against its own reading of the
 * same clock. Correct for any edge younger than 2^32 ms (49 days): the
 * difference is taken in 32 bits, so a wrap between the two readings cancels.
 * A stamp that reads later than `now_ms` (the clocks are one; it cannot) is
 * treated as 2^32 ms old, which is what the arithmetic says. */
int64_t fos_wake_edge_at_ms(uint32_t at_ms_low, int64_t now_ms);

/* `wake_schedule`: seconds from `utc_now` to the next multiple of
 * `interval_sec` on the frame's LOCAL clock — a daily frame wakes at local
 * midnight, an hourly one on the local hour (which differs from UTC's in a
 * :30 zone). `offset_minutes_at(t)` is local minus UTC at UTC second `t`
 * (DST-aware, NULL = UTC). A sleep across a DST change still ends on a local
 * boundary: the daily one an hour longer or shorter than a day, the hourly
 * one on the first top of the hour the shifted clock shows. Never 0: on a
 * boundary the answer is a whole interval. interval_sec 0 counts as 1. */
typedef int (*fos_wake_offset_fn)(int64_t utc_seconds);
uint32_t fos_wake_aligned_sleep_seconds(int64_t utc_now, uint32_t interval_sec,
                                        fos_wake_offset_fn offset_minutes_at);

/* An awake frame's wait to its next render, in milliseconds where the two
 * above count whole seconds: from `utc_now_ms` to the same local boundary
 * fos_wake_aligned_sleep_seconds names for the second it falls in. In whole
 * seconds, a one-second clock whose render took half of one waited a whole
 * second more after it and showed every other second. In (0, interval]. */
int64_t fos_wake_aligned_sleep_ms(int64_t utc_now_ms, uint32_t interval_sec,
                                  fos_wake_offset_fn offset_minutes_at);

/* The render task waits for its next render in slices (fos_client.c), each an
 * xEventGroupWaitBits that a touch or a command ends early, until a deadline.
 * How many ticks of `tick_ms` the next slice waits: what is left of the wait
 * (`left_us`), at most `max_slice_ms`, rounded UP, and never 0. A wait of 0
 * ticks returns at once: at 100 Hz the last few milliseconds of a wait were
 * one, nothing passed, and the render task spun on its core until a pass
 * happened to take that long (minutes, the task watchdog's IDLE1, a clock
 * that stopped). A `tick_ms` of 0 counts as 1. */
uint32_t fos_wake_slice_ticks(int64_t left_us, uint32_t max_slice_ms, uint32_t tick_ms);

/* The one wait that may be 0 ticks is a poll for idle work (a box that
 * scrolls drawing its rows ahead, fos_client.c): each empty poll draws a
 * slice, so a tap still goes first. Whether this pass draws one: work waiting,
 * nothing queued, and none of the bits the wait is for (`waited`) in what it
 * returned. xEventGroupWaitBits returns the whole group, and the group keeps
 * START_RENDER_LOOP_BIT set from boot on: compared whole, `bits` was never 0,
 * no slice was ever drawn, and the poll went round at 0 ticks until the next
 * render, the scene's interval away (an hour in the bench's scroll scene): the
 * task watchdog's IDLE1 every 30 s, and a console that stopped answering
 * (the SenseCAP Indicator, 2026-12-20). */
bool fos_wake_idle_work_due(bool pending, uint32_t bits, uint32_t waited, bool input_queued);

/* However the idle wait's passes go, a loop that has not slept for
 * FOS_IDLE_REST_AFTER_US sleeps a tick before its next wait (vTaskDelay: a
 * wait returns at once on a bit already set, whatever its ticks), so the idle
 * task on the render task's core, and what shares the core, get their turn.
 * `slept_us`: when a wait last ran out its ticks, or the loop last rested. */
#define FOS_IDLE_REST_AFTER_US 50000
bool fos_wake_idle_rests(int64_t now_us, int64_t slept_us);

/* A deep-sleeping frame's rest after a pass that rendered. The schedule
 * counts the interval from when the render was due, so a pass (the render,
 * then the panel's refresh) that outlasts the interval leaves the next render
 * already due: the frame slept the one-second minimum, rebooted and rendered
 * again, around the clock, on a battery (a 13.3" rainbow clock: a 60 s
 * interval, 4.3 minute passes, 2026-10-27). Such a frame rests at least as
 * long as the pass took, so it works at most half the time. `left_ms` is what
 * the schedule asked for, `pass_ms` how long the pass ran. At least 1. */
uint32_t fos_wake_rest_ms(int64_t left_ms, int64_t pass_ms);

/* How a boot treats Wi-Fi (main.c). A board with a touch panel is set up on
 * its own screen (the frame page, docs/scene-settings.md): it never opens the
 * setup hotspot, and its first picture waits for the network only on a timer
 * wake of a sleeping e-paper board, which nobody tapped and whose one picture
 * before it sleeps again wants its data. Even then a touch or a key ends the
 * wait. A board with nothing to join opens the frame page when it has no
 * scene to show. Every other board waits for the join and opens the hotspot
 * when it fails. `touch`: a touch panel answered at boot; `lcd`: the panel
 * shows a change at once; `timer_wake`: the deep-sleep timer woke the chip;
 * `wifi_saved`: a network is stored. */
typedef struct {
    bool on_screen;    /* set up on the screen: no hotspot, the boot never waits */
    bool join_behind;  /* the station joins while the boot and the scene go on */
    bool wait_first;   /* the first render waits for the join, until a touch or a key */
    bool frame_page;   /* nothing to join: the frame page when there is no scene */
} fos_wake_wifi_t;
fos_wake_wifi_t fos_wake_wifi_plan(bool touch, bool lcd, bool timer_wake, bool wifi_saved);

/* Whether the station rests between the AP's beacons (modem sleep) instead of
 * keeping its receiver open: on a frame that deep-sleeps, whose every awake
 * second is the cell's, and on any frame that is on its cell now. On USB, or
 * with nobody to say what powers it, a frame that stays awake answers at once. */
bool fos_wake_radio_rests(bool deep_sleeps, bool on_battery);

/* Whether the access point a wake tried first (the one joined before the
 * sleep) is tried once more after a WIFI_REASON_*: it answered and refused.
 * One that was not found or did not answer in time is not. */
bool fos_wake_same_ap_again(uint8_t reason);
