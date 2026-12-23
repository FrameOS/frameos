/*
 * Board buzzer: a passive piezo on one GPIO (GPIO45 on the Seeed reTerminal
 * E-series), driven by an LEDC PWM channel. It only sounds while the pin
 * toggles at an audible rate, so a chirp is "start the PWM, stop it a few
 * milliseconds later".
 *
 * Its job is feedback for the GPIO buttons. A press on an e-paper frame
 * changes nothing visible for seconds (the E1004's 13.3" panel takes ~30 s
 * to refresh, and a frame in deep sleep has to boot first), so the button
 * task clicks the moment it has registered a press and clicks again, lower,
 * on the release: a mechanical key's two clicks, so a tap and a one-second
 * hold both sound right and nothing drones. Each event a scene can hear
 * (docs/events-contract.json `buttons`) sounds the instant it happens, played
 * by the button task when its timing (fos_button_timing.c, the dispatcher's
 * rules on the same stamps) says so:
 *
 *   down         [tone 14]
 *   up           [0.7 tone 14], every up: a tap's, a double press's, a long press's
 *   doublePress  its second down is [1.5 tone 14] instead of the down click
 *   triplePress  its third down is [2 tone 14] (a key the frame's map binds three times)
 *   held         [tone 8, 0.5 tone 20] once, at longPressMs, when the scene's
 *                `longPress` comes; nothing more while the key stays down
 *   press        nothing of its own: its clicks were the down and the up
 *   refused      down [100 Hz 14], up [70 Hz 14]
 *
 * (notes as [pitch ms], `tone` the configured `buzzer_tone_hz`; the segment
 * lists are what the Buzzer Lab auditions.) A press that wakes the chip
 * clicks down as soon as the chip boots and is a press like any other from
 * then on: its duns, its up, a second tap's higher click.
 *
 * The pin is the live config's `buzzer_pin` (-1 = none) and the pitch its
 * `buzzer_tone_hz`, both read again on every tone: a settings push moves,
 * retunes or silences the buzzer without a reboot.
 *
 * The board's status LED (fos_led.h) follows every note: lit while one
 * sounds, dark for a rest and after the last. A frame with an LED and no
 * buzzer (none, or `buzzer_pin -1`) shows the same clicks, ticks and voice
 * cues in light, which is what a microphone next to a buzzer wants. A
 * board's vibration motor (fos_board_extras' motor_pin: the Waveshare AMOLED
 * 2.06's) follows them too, 30 to 600 ms a note, at any volume.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Once, early in boot, before anything chirps. */
void fos_buzzer_init(void);
/* Whether the frame makes its press sounds anywhere: a buzzer pin, a codec's
 * speaker, or a status LED or a vibration motor that follows the notes. The frame page offers its
 * Tap and click sounds only then (fos_frame_settings.c). */
bool fos_buzzer_sounds(void);
/* The buzzer plays sounds too (docs/audio.md "Playing on a buzzer"): it has
 * its pin, on a board whose buzzer is good enough, and there is no codec's
 * speaker to play them better. */
bool fos_buzzer_plays(void);
/* Its PWM lent to such a sound (fos_buzzer_pcm.c): the timer at a carrier of
 * 1 << `bits` ticks a period, `*channel` the caller's to drive. `tone` hears
 * every note while it is lent (its pitch, 0 for a rest), for the sound's mix.
 * False without a buzzer to drive. */
bool fos_buzzer_lend(unsigned bits, void (*tone)(uint32_t freq_hz), int *channel);
void fos_buzzer_take_back(void);
/* A button press registered: a 14 ms click at the press pitch. Returns at
 * once. No-op without a buzzer. */
void fos_buzzer_click_down(void);
/* Its release: the same click at 0.7 of the press pitch. */
void fos_buzzer_click_up(void);
/* The second down of a double press, in place of the down click: the same
 * click at 1.5 of the press pitch, so a double tap is heard as one. */
void fos_buzzer_double_down(void);
/* The third down of a triple press, in place of the down click: an octave
 * over the press pitch, one step past the double's. */
void fos_buzzer_triple_down(void);
/* An edge swipe the touch task saw become one: four clicks stepping up
 * (`rising`: a swipe up or sideways) or down (a swipe down from the top),
 * 14 ms each, so a swipe is heard apart from a press's two. */
void fos_buzzer_swipe(bool rising);
/* A key held to its long press, once: a short note falling to a longer low
 * one. */
void fos_buzzer_long_press(void);
/* A press the frame could not take (its queue is full): the same two
 * clicks, from a 100 Hz base instead of the press pitch — a dull "no" next
 * to the press's bright "yes". */
void fos_buzzer_reject_down(void);
void fos_buzzer_reject_up(void);
/* Any tone (the console's `beep`). Safe from any task; a tone while one
 * sounds replaces it. */
void fos_buzzer_tone(uint32_t freq_hz, uint32_t duration_ms);

/* A load someone is waiting for: from 1.5 s after `begin`, so an ordinary
 * partial update stays silent (the first after a long idle takes 1.4 s), a
 * quiet higher chirp and a lower one close together, every 1.3 s,
 * until `end` or 20 seconds. A press's click goes first. Safe from any task;
 * a `begin` while it runs changes nothing. */
void fos_buzzer_loading_begin(void);
void fos_buzzer_loading_end(void);

/* The voice chat's four outcomes (docs/voice-chat.md), pitched from the
 * press pitch like the clicks. Listening: four rising notes and a held top,
 * ~305 ms (the recording drops that long, so the microphone does not hear
 * it). Sent: two quick rising notes on the release, then a tick or a low bop
 * every two seconds until the answer. Ok: three rising notes when the answer came. Error: two
 * low notes. */
void fos_buzzer_voice_listening(void);
void fos_buzzer_voice_sent(void);
/* One tick of the wait after the release, every two seconds (fos_voice.c): a tiny
 * high tick while the recording still uploads, a low monotone bop while the
 * plane transcribes and answers. */
void fos_buzzer_voice_tick(bool thinking);
/* The chat did something to the frame (switched a scene, set a field). */
void fos_buzzer_voice_ok(void);
/* The chat only answered: two notes, the up-click's pitches. */
void fos_buzzer_voice_said(void);
/* Nothing was heard: one low note. */
void fos_buzzer_voice_nothing(void);
void fos_buzzer_voice_error(void);

/* One note of a sequence: `freq_hz` 0 is a rest. */
typedef struct {
    uint32_t freq_hz;
    uint32_t duration_ms;
} fos_buzzer_note_t;
#define FOS_BUZZER_NOTES_MAX 16
/* Notes back to back (at most FOS_BUZZER_NOTES_MAX), stepped by the stop
 * timer; returns at once. Like a tone, a sequence replaces whatever sounds. */
void fos_buzzer_play(const fos_buzzer_note_t *notes, size_t count);

/* A scene's frameos.tone() (docs/tones.md): `notes` as text, "hz:ms,..."
 * (fos_tone.h), played like a sequence; "" or NULL plays nothing. Not behind
 * Tap and click sounds: a scene's tone is the scene's, like the voice chat's
 * cues. True when the frame has anything to play it on (fos_buzzer_sounds).
 * Declared for the runtime in frameos_nim.h. */
bool fos_buzzer_scene_tone(const char *notes);
/* Until the notes sounding now are over, `max_ms` at most: a deep sleep
 * waits for a reminder's tone instead of cutting it off. */
void fos_buzzer_wait_quiet(uint32_t max_ms);
