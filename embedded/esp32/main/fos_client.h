/*
 * The frame loop. Two render modes:
 *  - local: the Nim runtime renders interpreted scenes on-device
 *  - remote: thin client fetches a backend diagnostic bitmap
 * Either way the bits end up in fos_display_blit(), then we wait out the
 * refresh interval (deep sleep if configured).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "frameos_display.h"

void fos_client_start(void);
/* How this boot treats Wi-Fi (main.c, fos_wake_wifi_plan), before
 * fos_client_start. `render_first`: it draws before the network, so the first
 * pass renders and then makes its backend pulls. `join_first`: the first
 * render waits for the background join (a timer wake nobody tapped), until a
 * touch or a key or 45 s after boot. `frame_page`: nothing to join, so the
 * first pass opens the frame page when there is no scene to show. */
void fos_client_set_boot_wifi(bool render_first, bool join_first, bool frame_page);
/* The station got its first address after the boot went on without it: the
 * scene renders again if a render began before (it had no network), and not
 * if none has, which will have it. Any task. */
void fos_client_render_after_join(void);
/* A tap or a key woke a frame asleep under its moon: a loading ring in its
 * place, drawn once, and the loading chirp until the first picture (the chirp
 * alone where no moon is on the glass: `sleep_mark` off). Early in boot, once the
 * panel is up; nothing on any other wake. */
void fos_client_wake_mark_begin(void);
/* Allow the render loop to run after startup has reserved its stack. */
void fos_client_resume(void);
/* Trigger an immediate render from another task (HTTP action, console). */
/* Repeated-OOM rescue (fos_client.c). A render that exhausts PSRAM and does
 * not get it back leaves a frame that can neither render nor reach the cloud,
 * so it restarts itself; after two consecutive rescues it stops rendering and
 * stays online instead, so a lighter scene can be assigned. */
void fos_client_render_recovery_boot(void);
bool fos_client_render_paused(void);
void fos_client_clear_render_pause(void);
void fos_client_render_now(void);
/* The microphone opened or shut (a recording, the voice chat): the recording
 * mark goes on or comes off the glass (docs/audio.md "Privacy"). Any task. */
void fos_client_hearing_changed(void);
/* Someone is tapping or pressing (the input hold, fos_animation.h): slow
 * chores on any task wait. */
bool fos_client_input_held(void);
/* A tap or a key queued, or one in the last 250 ms (async JS answers wait). */
bool fos_client_input_pending(void);
/* A press, a release or a key queued now (a finger's move does not count):
 * a render under way is dropped for it, the next one answers it
 * (frameos_nim_render's code 2, docs/jsx-ui.md "A render dropped for a tap"). */
bool fos_client_press_waiting(void);
/* Render now because somebody asked (a render verb, the console, a button,
 * the schedule): unlike fos_client_render_now, the scenes inside a split all
 * run, also those whose own interval has not come round. */
void fos_client_render_fresh(void);
/* Pull the backend's command queue as soon as the render task is idle (the
 * backend's nudge, fos_http.c `/api/action/commands`); the next pass pulls it
 * anyway. While the backend link task has the round trips it makes the pull
 * and hands the answer to the render task, which runs it. See fos_commands.h. */
void fos_client_request_commands_sync(void);
/* The same, pulled on the render task whatever the link task does, before
 * anything else the render task serves: for one who needs the answer in the
 * very next render (the voice relay, whose release follows). */
void fos_client_request_commands_pull_here(void);
/* Cut the render task's wait short so queued input (button presses) reaches
 * the scene promptly, WITHOUT asking for a render. */
void fos_client_wake_for_events(void);
/* The scene asked for a render (its render rule, after a touch or a key):
 * like fos_client_render_now(), but a run of them close together is a burst,
 * logged like an animation (fos_animation.h). */
void fos_client_render_for_scene(void);
/* Whether the caller is the render task: the one task scene code runs on. */
bool fos_client_on_render_task(void);
/* Keep Wi-Fi/HTTP available briefly after a control request on deep-sleep frames. */
void fos_client_keep_awake_ms(uint32_t ms);
/* The screen was locked or unlocked (fos_screen_lock; the render task's):
 * locked, the frame lets go of what held it awake and sleeps as a frame
 * nobody uses does; unlocked, somebody is at it. The next pass renders. */
void fos_client_screen_locked(bool locked);
/* How long a render's ask for its next one keeps a locked frame awake rather
 * than asleep until then: the marks a key or a touch brought up, a few
 * seconds (the dispatcher's LockHintMs). */
#define FOS_LOCK_MARKS_AWAKE_SEC 10
/* A scene payload the link task downloaded, taken into the runtime now (the
 * render task only). False when none was waiting. */
bool fos_client_take_link_payload(void);
/* Settings the link task fetched, applied now (the render task only). False
 * when none were waiting. */
bool fos_client_take_link_settings(void);
/* The backend link task has the round trips this pass (fos_backend_link_on). */
bool fos_client_link_on(void);
/* One more commands pull on the link task, soon: it reports the ETags of a
 * deploy's set just taken, so the backend records the deploy, and its own
 * `sync` is not made (fos_commands_fetch's `reporting`). Render task. */
void fos_client_request_report_pull(void);
/* The voice session's hold on the panel (docs/voice-chat.md): from the
 * hold until the answer, no render starts. What arrives meanwhile — the
 * chat's scene switch, then the state for the new scene — is applied as it
 * comes, and ONE render after the release shows it all, with the notice.
 * The hold ends at the release or after `ms`, whichever is first. */
void fos_client_hold_render(uint32_t ms);
/* End the hold and put the pending notice on the panel: with the render the
 * hold kept back when there is one, else drawn over the last image without
 * rendering the scene again. Any task. */
void fos_client_release_render(void);
/* Queue `text` for the panel: a notice box across the bottom of the image
 * (docs/voice-chat.md, the voice chat's transcript and reply), drawn at the
 * release. Shown once: the render after that takes it off, or a tap on it
 * or a key (fos_client_notice_takes). Any task; the text is copied. */
void fos_client_show_notice(const char *text);
/* What the voice chat's plane is doing while the frame waits for its answer
 * (docs/voice-chat.md "Progress on the panel"): `text` in the notice's box
 * over the last image, at once and in the fast waveform, on a panel that has
 * one (an LCD, e-paper with a partial update; nothing on the others, whose
 * refresh is seconds of flashing), while the session holds the panel. The
 * newest one is drawn. Any task; the text is copied. */
void fos_client_voice_progress(const char *text);
/* Stats for /status & console. */
uint32_t fos_client_render_count(void);
int64_t fos_client_last_render_ms(void);
/* Lowest-ever free bytes on the render task's 40 KB internal stack (FreeRTOS
 * high-water mark); 0 before the task starts. */
size_t fos_client_task_stack_free(void);

/* Recent metrics samples (one per render pass); entries oldest-first, each
 * `json` a strdup the caller frees. `timestamp` epoch seconds (pre-SNTP
 * values are seconds-since-boot epochs — filter on > 1e9 for wall time). */
typedef struct {
    double timestamp;
    char *json;
} fos_metrics_sample_t;
size_t fos_client_metrics_recent(fos_metrics_sample_t *out, size_t max);
/* Takes a metrics sample now, from any task: the EMDX task's, once it has
 * read the display's battery (fos_emdx.h). */
void fos_client_sample_metrics(void);
/* Timestamp of the newest sample (0 when none) — what the cloud client
 * compares against its last push to know whether one is still owed. */
double fos_client_metrics_newest_timestamp(void);
bool fos_client_last_refresh_skipped(void);
const char *fos_client_snapshot_mode(void);
bool fos_client_display_state_ready(void);
/* Last successfully rendered packed framebuffer, for HTTP preview. */
bool fos_client_snapshot_info(int *width, int *height, fos_pixel_format_t *format,
                              size_t *len, uint32_t *render_count, int64_t *render_ms);
esp_err_t fos_client_snapshot_copy(uint8_t *out, size_t out_len, int *width, int *height,
                                   fos_pixel_format_t *format, uint32_t *render_count,
                                   int64_t *render_ms);
/* Borrow the packed snapshot in place for a streaming reader (the cloud
 * image_get, the HTTP preview): on true the snapshot lock is HELD until
 * fos_client_snapshot_release(), and a render that needs the buffer waits
 * for it (bounded) — keep the hold to the seconds it takes to stream. False
 * when there is no snapshot or the lock stayed busy for timeout_ms. */
bool fos_client_snapshot_acquire(uint32_t timeout_ms, const uint8_t **buf, int *width,
                                 int *height, fos_pixel_format_t *format, size_t *len);
void fos_client_snapshot_release(void);
/* Which render the snapshot is, between acquire and release: a stream that
 * lets go between rows checks it is still reading the same picture. */
uint32_t fos_client_snapshot_render_count_locked(void);
/* True while a render is still owed: this boot's first pass has not finished,
 * or a render signal is queued. An image_get arriving now waits for it
 * instead of answering "no image" seconds before there is one. */
bool fos_client_render_pending(void);
/* main.c adds it to fos_on_restart: fos_display_before_restart, and the hash
 * of a picture that never got to the glass forgotten. */
void fos_client_before_restart(void);
/* A load starts, on the render task, with when it was asked for (a FreeRTOS
 * tick): the LCD's loading mark, or e-paper's quiet taps when someone at the
 * frame asked (fos_loading_taps_wanted). `end` for one that shows no picture
 * and after every render. */
void fos_client_loading_begin(uint32_t since_tick);
void fos_client_loading_end(void);
/* A scene switch begins (fos_scenes.c): the loading mark as above, and on
 * e-paper whose controller keeps the picture the loading tile up at once
 * while somebody is at the frame (docs/realtime-rendering.md "A press shows
 * at once"). Render task. */
void fos_client_switch_begin(uint32_t since_tick);
/* True while a render pass is rendering (fetches, scene, dither, panel
 * refresh); the OTA waits it out before it downloads (fos_ota.c). */
bool fos_client_render_in_flight(void);
/* What a scene (app.frame) and the frame page are told: the battery's charge
 * 0..100 as the last metrics sample believed it, -1 without a battery; whether
 * it takes charge (1 or 0, -1 not known; the render task's alone); the Wi-Fi
 * signal in dBm, 1 on no network, 0 when the chip cannot say. Cheap enough to
 * ask per render. */
int fos_client_battery_percent(void);
int fos_client_battery_charging(void);
int fos_client_wifi_rssi(void);

/* Rendering on the server (docs/server-rendering.md). Whether this board can
 * run its scenes itself: the runtime is compiled in and the panel fits the
 * module's PSRAM. main.c says so once, at boot, before any network. */
void fos_client_set_local_render_capable(bool capable);
bool fos_client_local_render_capable(void);
/* "local" or "remote": where this frame's scenes run by its setting (a board
 * without a runtime is always remote), as hardware.renderMode reports it. */
const char *fos_client_render_mode_name(void);
/* A plane changed the frame's render mode: a refusal it gave before is
 * forgotten and the next pass renders the new way, now. Any task. */
void fos_client_render_mode_changed(void);
/* Whether this pass runs the scene here (the frame's setting, a board able
 * to, and no refusal from the plane in force), else its plane renders it.
 * Any task. */
bool fos_client_renders_locally(void);
/* Rendered on the server: hold one event a scene here would have heard for
 * the next render pull (fos_render_relay.h, docs/server-rendering.md "Keys,
 * touch and the schedule"), `origin` as the contract names it. Asks for no
 * pull itself: fos_events.c wakes the render task, which sends what is held
 * once the input is decided. False when it was not held. Any task. */
bool fos_client_relay_event(const char *origin, const char *name, const char *payload_json);
/* Whether a press at this wire position (0..32767 over the panel,
 * fos_touch_wire) lands on something the picture showing does something
 * with (docs/server-rendering.md "The click"): by the press map its plane
 * sent with it when it was rendered on the server, by the one the runtime
 * left after its last render when the scene runs here. 1 taken, 2 taken by
 * the frame's keyboard (the runtime's map alone says so), 0 not, -1
 * no map (no panel, or no render yet). Any task, no lock. */
int fos_client_press_taken(int wire_x, int wire_y);
/* A press at this wire position lands on the voice chat's notice while it is
 * on the panel (docs/voice-chat.md): the press is the notice's alone, and the
 * notice comes off once the finger lifts. The touch task drops the finger's
 * reports until then, so the scene hears none of them. Any task. */
bool fos_client_notice_takes(int wire_x, int wire_y);
/* A key went down: the notice comes off once the press is decided, unless
 * the render the press asks for takes it off first. The key still goes to
 * the scene. Any task. */
void fos_client_notice_dismiss(void);
/* The same, and for 3 (one element of the scene's UI, taken: the runtime's
 * map alone says so) its box on the panel, x0, y0, x1, y1 past the last
 * pixel, into `box`: what a press lights at once (fos_display_press_begin). */
int fos_client_press_find(int wire_x, int wire_y, int box[4]);
/* The touch task: a press landed that the map says is taken (`taken`, and
 * for 3 the element's box on the panel). On e-paper the LED lights until its
 * answer has been drawn, and on a scene whose taps are slow the render task
 * inks the box before handing the press on. Nothing on an LCD, whose touch
 * task lights the press itself. Any task. */
void fos_client_press_seen(int taken, const int box[4]);
/* Rendered on the server: a pointer pressed (true) or lifted through the
 * frame's HTTP API. While one is pressed the relay waits for its lift, as it
 * waits for a finger on the glass, so the plane hears the press whole. Any
 * task. */
void fos_client_http_press(bool down);
/* turnOn (1), turnOff (0), toggleScreen (-1) for a frame whose dispatcher is
 * not here (rendered on the server): the backlight is the board's. Any task. */
void fos_client_set_display_power(int on);
/* The glass's brightness the client last set, percent; -1 before the first
 * (or on a display that cannot dim). */
int fos_client_brightness_now(void);
/* Whether the screen is off (turnOff, toggleScreen, or dimmed to 0 where the
 * scene runs here): nothing renders meanwhile. */
bool fos_client_screen_dark(void);

/* app.frame.dimmed (the runtime's, on the render task): 1 while the glass is
 * at its dim level after idle (dim_after_seconds), 0 while not, -1 on a glass
 * whose level this firmware does not set. A scene that read it once is drawn
 * again whenever the dim comes or goes. */
int fos_client_dimmed(void);
/* The level the settings ask for now, to the glass if it changed (the frame
 * page's brightness, set as a finger drags it). The render task. */
void fos_client_apply_brightness(void);
/* Something other than a render drew the panel (the portal's screen, a
 * console display_test): what the panel shows is no longer the last render,
 * so the next one refreshes and asks the plane for its picture whole. Any
 * task; the render task acts on it. */
void fos_client_note_panel_drawn(void);
