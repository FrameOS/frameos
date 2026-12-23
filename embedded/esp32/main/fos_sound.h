/*
 * The frame's volume and mute on the ESP32 (docs/audio.md): the four volume
 * commands, a change from the frame page, and what the board says about its
 * outputs. The rule of a level and of each command is fos_volume.c's
 * (frameos/src/frameos/audio, one file for every host); what sounds reads the
 * level from the config at every note (fos_buzzer.c's duty, fos_codec.c's
 * tone ring), so a change is heard at the next one.
 *
 * A board has one output that sounds, its buzzer or its codec's speaker (the
 * status LED follows the notes and is no sound): nothing to route. The
 * codec's speaker plays media too (fos_audio_player.c: frameos.audio), and
 * so does a buzzer good enough for it (fos_buzzer_plays).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* A buzzer pin or a codec's speaker: something the volume is heard on. */
bool fos_sound_present(void);

/* `volumeUp`, `volumeDown`, `setVolume` or `toggleMute` with its payload (a
 * JSON object, `step`, `volume`, `muted`), said by `origin` (an origin's
 * contract name): the frame's level changed, kept and reported
 * (fos_sound_level_changed), then one short signal at the new level. False
 * for any other command. Safe under the runtime lock: it does what the frame
 * page's apply does there. */
bool fos_sound_command(const char *origin, const char *command, const char *payload_json);

/* The level in the config changed (a command, the frame page): saved, one
 * `sound:volume` line a backend adopts (app/utils/frame_settings_adopt.py),
 * a state report the cloud's mirror follows (hardware.volume, hardware.muted),
 * and one short signal at the new level unless muted or the press sounds are
 * silent. */
void fos_sound_level_changed(const char *origin);

/* The microphone's switch or gain in the config changed (the frame page):
 * saved, one `sound:input` line a backend adopts, a state report the cloud's
 * mirror follows (hardware.microphoneOff, hardware.inputGain). */
void fos_sound_input_changed(const char *origin);

/* One short signal at the frame's level, as a press's: nothing when muted or
 * when Tap and click sounds are silent. */
void fos_sound_tick(void);

/* The board's outputs as the planes and the frame page read them
 * (hardware.soundOutputs): a JSON array, `[]` on a board that sounds nowhere.
 * Returns the length written, or -1 when `len` is too small. */
int fos_sound_outputs_json(char *buf, size_t len);

/* `app.frame.sound`'s values (docs/audio.md "A scene's API"), plain for the
 * Nim side (sound_embedded.nim declares the same; the size pins it): the
 * frame's level, the KIND of output each kind of sound goes to ("" none),
 * and the kind of input a recording hears with ("pdm", "codec"; "" none or
 * the microphone off). */
typedef struct {
    int32_t volume;
    int32_t muted;
    int32_t microphone_off;
    char feedback[12];
    char media[12];
    char record[12];
} fos_sound_facts_t;

#define FOS_SOUND_FACTS_BYTES 48
_Static_assert(sizeof(fos_sound_facts_t) == FOS_SOUND_FACTS_BYTES, "sound_embedded.nim reads this layout");

void fos_sound_facts(fos_sound_facts_t *out);

/* The kind of input a recording hears with now: "pdm" (a PDM microphone's
 * pins), "codec" (the codec's ADC), "" with none or the microphone off. */
const char *fos_sound_record_input(void);

/* The board's inputs as the planes read them (hardware.soundInputs: `{id,
 * kind, name, present}`), a JSON array, `[]` on a board that hears nothing.
 * Returns the length written, or -1 when `len` is too small. */
int fos_sound_inputs_json(char *buf, size_t len);
