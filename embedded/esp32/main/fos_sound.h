/*
 * The frame's volume and mute on the ESP32 (docs/audio.md): the four volume
 * commands, a change from the frame page, and what the board says about its
 * outputs. The rule of a level and of each command is fos_volume.c's
 * (frameos/src/frameos/audio, one file for every host); what sounds reads the
 * level from the config at every note (fos_buzzer.c's duty, fos_codec.c's
 * tone ring), so a change is heard at the next one.
 *
 * A board has one output that sounds, its buzzer or its codec's speaker (the
 * status LED follows the notes and is no sound): nothing to route.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>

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

/* One short signal at the frame's level, as a press's: nothing when muted or
 * when Tap and click sounds are silent. */
void fos_sound_tick(void);

/* The board's outputs as the planes and the frame page read them
 * (hardware.soundOutputs): a JSON array, `[]` on a board that sounds nowhere.
 * Returns the length written, or -1 when `len` is too small. */
int fos_sound_outputs_json(char *buf, size_t len);
