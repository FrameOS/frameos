/*
 * C surface of the FrameOS Nim runtime.
 *
 * The real implementation is Nim code from frameos/src/embedded compiled to C
 * (see build_nim.sh) and dropped into this component's nimcache/ directory.
 * When no nimcache is present the stub implementation reports "unavailable"
 * and the firmware falls back to thin-client mode.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* True when the Nim runtime is compiled in. */
bool frameos_nim_available(void);
/* The scene canvas: one PSRAM block of `len` bytes claimed once and kept for
 * the device's uptime (fos_display_canvas_bytes() for the selected panel).
 * Call at boot, before Wi-Fi, so the multi-MB contiguous run exists before
 * the heap fragments; the Nim renderer draws every frame into it. Returns
 * false (and keeps any earlier reservation) when PSRAM cannot supply it;
 * the renderer then falls back to its heap. */
bool frameos_nim_reserve_canvas(size_t len);
/* The reserved block, claiming (or growing) it on demand. NULL on failure. */
void *frameos_nim_canvas_buffer(size_t len);
size_t frameos_nim_canvas_reserved(void);
/* The scene canvas IS this buffer (a sixteen-grey panel's packed picture,
 * main.c): reserved once, never freed, nothing else reserved for it. Given
 * the canvas block itself (frameos_nim_canvas_buffer), the canvas holds the
 * panel's picture in its first bytes (a colour panel's 565 canvas, main.c
 * canvas_holds_panel_picture) and is shared from then on. */
void frameos_nim_share_canvas(void *buffer, size_t len);
bool frameos_nim_canvas_shared(void);
void *frameos_nim_shared_canvas_buffer(void);
/* Something other than a render drew over the canvas (the shared panel
 * buffer lent to a status screen): the next render draws it whole. */
void frameos_nim_canvas_forget(void);
/* One-time init: panel dimensions + the backend credentials the runtime's own
 * uploads use. Safe to call when unavailable (returns false). Allocates the
 * Nim heap (PSRAM via malloc). */
bool frameos_nim_init(int width, int height, const char *frame_name,
                      uint32_t max_http_response_bytes, const char *backend_url,
                      const char *api_key, bool server_send_logs, int rotate);
/* Render the current scene into `buf` using the FOS_PIXEL_* wire format.
 * Returns 0 on success. */
int frameos_nim_render(uint8_t *buf, size_t len, int pixel_format);
/* Render the current scene and allocate the packed output after the full RGBA
 * scene image is created. The caller owns `*buf` and must free it with free().
 * This lowers peak PSRAM on large panels. */
int frameos_nim_render_alloc(uint8_t **buf, size_t *len, int pixel_format);
/* Where the last frameos_nim_render_alloc changed the panel buffer it drew in
 * (a sixteen-grey canvas that is that buffer), in its pixels: true with the
 * box (w or h 0: nowhere) when the render knows, false when it could have
 * written anywhere. One SVG repainted in its own frame's damage knows
 * (svg_frames.nim takePanelPaint); fos_display_hint_damage takes it. */
bool frameos_nim_render_damage(int *x, int *y, int *w, int *h);
/* The picture the last render drew, packed again without running the scene:
 * what a panel settles from once nobody is tapping (fos_display_settle_due).
 * -1 when the last render did not leave one. As frameos_nim_render_alloc,
 * the caller owns `*buf`. */
int frameos_nim_repack_alloc(uint8_t **buf, size_t *len, int pixel_format);
/* Render the current scene into the panel's own buffer — an LCD's back frame
 * buffer (fos_display_render_target), shown afterwards with a buffer switch
 * and no copy. Where the scene canvas can be that buffer (a 565 panel,
 * unrotated) the scene draws straight into it and nothing is packed;
 * otherwise this packs into it like frameos_nim_render. `generation` counts
 * the writes the firmware made into this buffer: unchanged since the last
 * render into it, a scene drawn whole from one SVG or UI repaints only what
 * changed (frameos/utils/svg_frames.nim). Returns 0 on success; 2 when a
 * press, a release or a key came while it ran (fos_client_press_waiting) and
 * it drew nothing (the buffer is as it was: show nothing, render again); on
 * an out-of-memory abort the buffer holds a part-drawn frame. */
int frameos_nim_render_panel(uint8_t *buf, size_t len, int pixel_format, uint32_t generation);
/* An animation's quiet frames (main/fos_animation.h): no per-render line and
 * no scene log lines while on. */
void frameos_nim_set_quiet(bool quiet);
/* Keep the scene's JS app interpreters between renders while render headroom
 * allows (yes on a frame that does not deep-sleep): the next render calls
 * into them instead of building and compiling them again. They still go
 * before a render or decode that finds headroom short. */
void frameos_nim_set_keep_js(bool keep);

/* The storages a JS app has (app.frame.storages, the asset calls' `storage`):
 * the internal storage's path, or NULL without one, and whether the assets
 * path is a card that mounted. */
void frameos_nim_set_storages(const char *internal_path, bool card);
/* What the live JS app interpreters hold (walks their heaps: not per frame). */
size_t frameos_nim_js_runtime_bytes(void);
/* Backward-compatible 1bpp entrypoint used by older builds/tests. */
int frameos_nim_render_1bpp(uint8_t *buf, size_t len);
/* Free-form info string (Nim/runtime versions, render counter). */
const char *frameos_nim_info(void);
/* JSON with current interpreted-scene state and selectable scenes. */
/* Packed-framebuffer allocator hooks. main/ installs fos_framebuffer_acquire
 * and fos_framebuffer_release so every render packs into the buffer reserved
 * at boot; the render task releases it through the same pair. */
void frameos_nim_set_render_buffer_hooks(void *(*acquire)(size_t len),
                                         void (*release)(void *ptr));
/* Grow big Nim and QuickJS heap blocks by malloc + copy + free, the copy
 * with interrupts on, instead of the IDF heap's realloc that copies under
 * its spinlock (fos_qjs_glue.h, fos_heap_realloc). main/ turns it on for an
 * RGB LCD, whose scan-out refill interrupt cannot wait out the copy. */
void frameos_nim_set_realloc_outside_lock(bool on);
/* Scene-switch hook. A scene's own `setCurrentScene` dispatch reaches the Nim
 * runtime, but switching is the firmware's: the scene may have to be read off
 * flash and the choice is persisted. main/ installs fos_scenes_select, which
 * only queues — the render task applies it on its next pass. */
void frameos_nim_set_scene_select_hook(bool (*select)(const char *scene_id));
/* Device-command hook, the same arrangement: a device command that reaches the
 * Nim dispatcher (a scene may say `metrics`) is the firmware's to carry out.
 * main/fos_events.c installs its one runtime_command(); `command` is the
 * contract name ("metrics", "reload", "restart", "reboot", "uploadScenes").
 * The hook runs on whatever task called into Nim, under the runtime lock: it
 * must not call back into the Nim runtime. */
void frameos_nim_set_runtime_command_hook(bool (*hook)(const char *command, const char *payload_json));
/* Scene state across deep sleep (main/fos_scene_state.c). The runtime keeps a
 * scene's public state in a file through these: `load` returns a malloc'd
 * JSON object the runtime frees (NULL = none), `save` replaces it (an empty
 * object forgets). Both run on whatever task entered the runtime, under the
 * runtime lock, and must not call back into it. */
void frameos_nim_set_scene_state_hooks(char *(*load)(const char *scene_id),
                                       bool (*save)(const char *scene_id, const char *json));
/* The display's power for turnOn / turnOff / toggleScreen (docs/events.md):
 * called on the render task by the dispatcher; NULL switches nothing. */
void frameos_nim_set_display_power_hook(void (*hook)(bool on));
void frameos_nim_display_power(bool on);
char *frameos_nim_scene_state_load(const char *scene_id);
bool frameos_nim_scene_state_save(const char *scene_id, const char *json);
const char *frameos_nim_scene_info_json(void);
/* The id of the scene showing, "" for none, into `out`: what
 * frameos_nim_scene_info_json says as `currentSceneId`, without building the
 * list of every scene around it (5.7 ms a frame with 25 scenes on a SenseCAP
 * Indicator, asked by every render pass, 2026-11-18). */
void frameos_nim_current_scene_id(char *out, size_t len);
/* The id and the name of the scene showing, copied under the runtime lock.
 * What frameos_nim_scene_info_json returns is the runtime's one buffer, read
 * after the lock is given back: another task asking for it then (the HTTP
 * server, the console) builds it again under the reader, and render lines
 * went out with an empty scene (13 in a hardware bench run, 2026-11-19). */
void frameos_nim_current_scene(char *id, size_t id_len, char *name, size_t name_len);
/* Same, but gives up after timeout_ms (-1 = wait forever, 0 = try once).
 * NULL means exactly one thing: the wait timed out because the runtime is
 * busy (a render holds the runtime lock for its whole duration, over a
 * minute on a 13.3" panel). Every other outcome — including "no runtime
 * compiled in" and "no scene selected yet" — is a non-NULL JSON string, so
 * a caller can tell "unknown right now" from "genuinely nothing" and leave
 * a field out rather than report an empty one as the truth. */
const char *frameos_nim_scene_info_json_wait(int timeout_ms);
/* The voice key's screen digest (frameos/voice_screen.nim: what a person
 * could press, type into or scroll on the scene showing), copied into PSRAM
 * under the runtime lock: the caller frees it. NULL when the runtime is busy
 * past timeout_ms, has no scene, or there was no memory. */
char *frameos_nim_voice_screen_copy(int timeout_ms);
/* JSON state for the active interpreted scene. */
const char *frameos_nim_scene_state_json(void);
const char *frameos_nim_scene_state_json_wait(int timeout_ms);
/* Both of the above from ONE acquisition of the runtime lock, for callers
 * that build a hello/state message (the cloud WebSocket task must not queue
 * behind a render three times over). Returns false, and sets both out
 * pointers to NULL, when the wait timed out; true otherwise, with both
 * strings valid until the next scene-info/state call. Either out pointer
 * may be NULL. */
bool frameos_nim_scene_snapshot_wait(int timeout_ms, const char **info_json,
                                     const char **state_json);
/* Select an interpreted scene by id; the next render initializes it. */
bool frameos_nim_set_scene(const char *scene_id);
/* The scene switcher as the frame's home (docs/scene-switcher.md "The
 * frame's home"), with nothing to go back to: false on a frame that takes no
 * taps (e-paper with keys alone), which shows its resident scene instead. */
bool frameos_nim_open_home(void);
/* Whether the scene runs in a window of a desktop layout already
 * (docs/scene-layouts.md "Windows"): selecting it brings it to the front,
 * with nothing to read off flash. */
bool frameos_nim_scene_running(const char *scene_id);

/* Install interpreted scenes: the scene objects of a backend scenes.json, by
 * where they start and how long they are (fos_store_split_scenes), read where
 * they lie; code nodes run on QuickJS, app nodes on the AOT-compiled standard
 * library. Returns the number of scenes loaded (0 = bad payload or runtime
 * unavailable). Hot-swaps live scenes. */
int frameos_nim_load_scenes(const char *const *scenes, const size_t *lens, int count);
/* Lazy scene loading (fos_scenes.c per-scene store). The catalog is every
 * scene available on flash — ids and names only, nothing parsed — so a frame
 * can list and switch scenes while holding just one in memory. load_scene
 * makes exactly one resident, tearing down the previous one. */
int frameos_nim_set_scene_catalog(const char *index_json);
int frameos_nim_load_scene(const char *scene_json);
/* The resident scene goes (its QuickJS context, app instances, kept
 * interpreters) before a scene's file is read again: the first read found no
 * room for it (fos_scenes.c load_scene_slot). The next render builds it
 * again if no other scene comes. */
void frameos_nim_drop_scene(void);
/* The next render was asked for (a render verb, the console, a button, the
 * schedule) rather than timed: every scene inside the current one runs, also
 * those whose own interval has not come round (frameos/scene_rhythm.nim).
 * Call on the render task, right before the render. */
void frameos_nim_request_fresh_pass(void);
/* The next render is the firmware's own ask (a link's code came, a network
 * joined, a store's answer): the scene showing runs, also inside a layout,
 * and no other before its time. Call as the one above. */
void frameos_nim_request_scene_pass(void);
/* Someone is tapping (the input hold): a UI's chrome due only because its
 * time came waits (scene_rhythm.nim rhythmInteractive). Told before a render. */
void frameos_nim_set_interactive(bool on);
/* A chrome waited for the tapping to stop: render once. Asking clears it. */
bool frameos_nim_chrome_owed(void);
/* Install the service settings the settings poll just fetched
 * (docs/cloud-frames.md, "Service settings"). `json` is the `settings` OBJECT
 * — group → field → value, a group a service — never the whole response
 * envelope. A group absent from it is DELETED on the device. "{}" (or NULL)
 * clears them all, which is what a `403 insufficient_scope` means. Values never appear in a log line. */
void frameos_nim_apply_service_settings(const char *json);
/* Refresh interval requested by the active scene, seconds; 0 = no opinion. */
/* Per-node memory profile in the interpreter (console `set debug 1`). */
void frameos_nim_set_debug(int enabled);
/* A long render lets its core's other tasks run (frameos_nim_glue.c). */
void fos_render_breathe(void);
void fos_render_breathe_reset(void);
/* What the render canvas needs from the heap (0: the panel buffer or the
 * reserved block); the OOM restart policy reads it. */
void frameos_nim_set_canvas_heap_bytes(size_t bytes);
/* Fallback fit for image consumers without their own placement
 * (contain/cover/stretch/center; console `set scaling_mode`, settings sync,
 * cloud set_settings). Applied live — no restart. */
void frameos_nim_set_scaling_mode(const char *mode);
/* frame.json's `renderScale` (docs/jsx-ui.md "Scale"): JSX from .tsx/.jsx
 * apps is laid out for a panel this many times smaller and drawn sharp at
 * full size. 0 = automatic (the runtime's, from the panel size), at most 4;
 * anything else is ignored. Live, one value per pass like scaling_mode
 * (console `set render_scale`, settings sync, cloud set_settings). */
void frameos_nim_set_render_scale(double scale);
/* The rotation the picture is drawn at, live (fos_rotation.c: auto-rotate):
 * the scene's canvas turns, the packers and the press map with it, and every
 * kept canvas is let go. False when the runtime is not up or the rotation is
 * not 0, 90, 180 or 270. Render task, between renders. */
bool frameos_nim_set_rotation(int rotate);
/* Which way gravity pulls along the picture's axes in thousandths of g
 * (fos_imu.c), for frameos.accelerometer(): false without an accelerometer.
 * Provided by the firmware, called by the runtime. */
bool fos_imu_gravity(int *x_mg, int *y_mg, int *z_mg);
/* The air at the frame in hundredths of a degree Celsius and of a percent of
 * relative humidity (fos_climate.c), for frameos.climate(): 1 with a reading,
 * 0 where the board's sensor did not answer, -1 without a sensor. Provided by
 * the firmware, called by the runtime on the render task. */
int fos_climate_latest(int *centi_celsius, int *centi_humidity);
/* frameos.tone() (docs/tones.md): plays `notes`, "hz:ms,..." with 0 Hz a
 * rest, as the runtime writes them (tones.nim normalizeTones), on the buzzer,
 * the codec's speaker or the status LED, replacing whatever sounds; "" plays
 * nothing. True when the board has one of them to play it on. Provided by the
 * firmware (fos_buzzer.c), called by the runtime on the render task. */
bool fos_buzzer_scene_tone(const char *notes);
/* frame.json's `colors` block as compact JSON ("" = defaults); live, one
 * string per pass like scaling_mode (docs/asset-color-profiles.md). */
void frameos_nim_set_colors(const char *json);
/* frame.json's `palette` colour list as compact JSON ("" = the panel's own
 * table); live, one string per pass like colors. */
void frameos_nim_set_palette(const char *json);
/* frame.json's `eventMap` rule list as compact JSON ("" = none; docs/events.md
 * "Event map"): what the frame's buttons do whatever scene shows. Live, one
 * string per pass like colors; the dispatcher applies it to the next press. */
void frameos_nim_set_event_map(const char *json);
/* The chip woke from a deep sleep it went into with the screen locked
 * (fos_screen_lock_kept): the dispatcher is locked again, as rule `rule` of
 * the frame's event map says (-1: as a `screenLock` without a payload locks).
 * After frameos_nim_set_event_map, before the boot's first key is delivered.
 * Nothing is asked to be drawn, unless a touch at the glass was the wake
 * (`touched`) and the lock shows its marks at one: a render is asked for
 * (frameos_nim_render_requested), as for a key the wake replays. */
void frameos_nim_restore_lock(int rule, bool touched);
/* The glass dimmed because nobody used the frame, or not (dim_after_seconds,
 * fos_client.c): the key or touch at the frame that brightens it then goes
 * nowhere else, as on a dark screen (the dispatcher's `dimmed`, which that
 * input and a display change clear by themselves). Not from inside a Nim
 * call: the wait's. */
void frameos_nim_set_dimmed(bool dimmed);
/* The frame's own keyboard layout as JSON (keyboard.json, main/fos_bt.c;
 * frameos/keyboard_tables.nim has the shape), "" for none: the firmware
 * knows `us` alone. False when it did not read (the log says why). */
bool frameos_nim_set_keyboard_layout_json(const char *json);
/* Facts for the built-in status screen (drawn when no scene is loaded), as
 * values: the strings are copied before this returns, NULL is "". Push them
 * before a render pass that may draw that screen; stored, not rendered.
 * Read field for field by embedded_main.nim's FosStatusInfo. */
typedef struct {
    const char *name, *panel, *ip, *cloud_url, *cloud_state, *backend_url, *version;
    bool cloud_connected;
    bool setup_on_screen; /* a touch LCD, set up from the settings panel, no portal */
} fos_status_info_t;
void frameos_nim_set_status_info(const fos_status_info_t *info);
/* The next render draws the setup hotspot's screen (the status screen's app
 * with these facts, embedded_scene.nim: the code that joins it, in the
 * runtime's font) instead of the scene; a NULL `ssid` ends that. False when
 * the runtime is not up. */
bool frameos_nim_set_portal_screen(const char *ssid, const char *pass, const char *ip);
/* The frame's IANA time zone name (frameConfig.timeZone in scenes: the
 * weather app's open-meteo `timezone=`, `frame.timeZone` in JS apps). The
 * C side installs the matching POSIX rule itself (fos_tz.h); this only
 * tells scenes the name. "" = UTC. Applied live. */
void frameos_nim_set_time_zone(const char *time_zone);
/* Load a per-zone tzdata slice (lib/tz.nim shape) into chrono and get back
 * the POSIX TZ rule in force for `time_zone` now, for setenv("TZ"). False
 * (rule_out = "") when the runtime is not up — thin clients have no chrono
 * and keep UTC — or the slice does not hold the zone. */
bool frameos_nim_load_tz_data(const char *slice_json, const char *time_zone, char *rule_out, size_t rule_len);
double frameos_nim_scene_interval(void);
/* Whether somebody waits for the next pass, so it may show the loading mark:
 * not an animation or a clock, and with a layout only a pass that runs the
 * scene itself (scene_rhythm.nim, rhythmAwaited). */
bool frameos_nim_scene_awaited(void);
/* Sleep override from the scene's last render (logic/nextSleepDuration);
 * negative = no override. Consult only right after a successful render. */
double frameos_nim_next_sleep(void);
/* True once when a scene event requested a redraw (clears the flag). */
bool frameos_nim_render_requested(void);
/* Keep the press map of every render (true: a board with touch, from
 * fos_touch_start), so that frameos_nim_press_map_takes can answer. */
void frameos_nim_keep_press_map(bool keep);
/* Whether a press at panel pixel (x, y) lands on something the picture the
 * last render drew does something with: 1 taken, 2 taken by the frame's
 * keyboard (a key: never an edge swipe), 0 not, -1 no map (none
 * kept, or no render yet). No lock, any task: the touch task's click
 * (docs/server-rendering.md "The click"). */
int frameos_nim_press_map_takes(int x, int y);
/* The same, and the panel rectangle of the entry that answers into `box`
 * (x0, y0, x1, y1, x1 and y1 past the last pixel; untouched for -1 or 0):
 * 3 is one element of the scene's UI, taken, whose box a fast panel lights
 * at the press before any render (fos_display_press_begin). */
int frameos_nim_press_map_find(int x, int y, uint16_t box[4]);
/* Time passing for the dispatcher's input state (a held button is a
 * `longPress` at every whole second, a short press whose double-press window
 * closed a `press`): true when it made an event, in which case the
 * render flag may be set. Tries the runtime lock once and does nothing when a
 * render holds it — the hold is reported on release then. */
bool frameos_nim_tick(void);

/* How long until a JS app's timer is due (docs/async-js.md), in ms: 0 when an
 * answer is ready now, -1 when nothing waits. The render task's idle wait
 * sleeps no longer; frameos_nim_tick runs them. */
int frameos_nim_next_async_ms(void);
/* Work a box that scrolls has between frames (its rows drawn before they
 * come into sight): whether there is any, and one slice of it (about 10 ms),
 * true when more is left. The idle wait polls while there is. */
bool frameos_nim_idle_pending(void);
bool frameos_nim_idle_work(void);
/* Hand one event to the Nim dispatcher (frameos/event_loop.nim), which queues
 * it and drains the queue before this returns. `origin` is who said it: ONE
 * FOS_ORIGIN_* bit of main/fos_events_gen.h (this component cannot include
 * main/'s header, hence the plain integer), stamped by the producer's entry
 * point and never read from the payload. False when the event came to nothing:
 * an origin that may not say it, no scene, bad JSON. Firmware code does not
 * call this directly — main/fos_events.c is the one entry point, and it owns
 * what the firmware does itself (render, scene switches, device commands).
 * Waits for the runtime lock, i.e. behind a render in progress. */
bool frameos_nim_send_event(uint32_t origin, const char *event, const char *payload_json);
/* Same, but gives up on the runtime lock after timeout_ms (-1 = wait forever,
 * 0 = try once), for the tasks that must not park behind a 90 s render: the
 * cloud WebSocket task above all (see frameos_nim_scene_info_json_wait). A
 * false return with *busy set means the lock was not obtained and the event
 * was NOT delivered; `busy` may be NULL. The render flag is not read here —
 * frameos_nim_render_requested() waits for the same lock — so a bounded caller
 * wakes the render task instead, which polls it (fos_client_wake_for_events). */
bool frameos_nim_send_event_wait(uint32_t origin, const char *event, const char *payload_json,
                                 int timeout_ms, bool *busy);

/* One input event a device of the frame made, as values (docs/greenfield.md
 * step 2.5): the touch panel, the keys, a Bluetooth keyboard or mouse. No
 * JSON is written for it and none is parsed on the render task: the Nim side
 * (frameos/input_event.nim, `FosInput`) reads the struct, and the scene's
 * payload is made at delivery, only when a listener exists. Pinned on both
 * sides by its size (FOS_INPUT_SIZE). */
#define FOS_INPUT_POSITION (1u << 0) /* x, y: a position, 0..FOS_POINTER_WIRE_MAX across the panel */
#define FOS_INPUT_RELATIVE (1u << 1) /* x, y: a relative mouse's movement, in counts */
#define FOS_INPUT_STAMPED (1u << 2)  /* at_ms: when the device saw it (esp_timer ms) */
#define FOS_INPUT_REPEAT (1u << 3)   /* a key held, typing again */
#define FOS_INPUT_WAKE (1u << 4)     /* the key's down woke the chip */
#define FOS_INPUT_CLAIMED (1u << 5)  /* the frame took this press (a voice hold) */
#define FOS_INPUT_LEVEL (1u << 6)    /* a gpio edge that says its line's level (action) */
#define FOS_INPUT_TRAIL_MAX 32       /* positions a coalesced move carries (FOS_TOUCH_PASSED_MAX) */
#define FOS_INPUT_SIZE 216
typedef struct {
    uint8_t event;       /* fos_event_id_t (main/fos_events_gen.h): its place in the contract */
    uint8_t flags;       /* FOS_INPUT_* */
    int8_t pointer_type; /* 0 mouse, 1 touch, 2 pen (the contract's pointer.types) */
    int8_t action;       /* gpio: 0 down, 1 up; button: its place in the contract's
                          * buttons.actions; -1 none */
    uint16_t trail_len;  /* positions in `trail` */
    int32_t pointer_id;  /* 0 the one mouse cursor, touch contacts from 1 */
    int32_t button, buttons;
    int32_t x, y;        /* a pointer's position or movement, a wheel's notches */
    int32_t code;        /* a key's Linux KEY_* number, a gpio or button key's pin */
    int64_t at_ms;
    char label[32];      /* a gpio or button key's label */
    char role[16];       /* the role the board gives a key, "" for its label's */
    uint16_t trail[2 * FOS_INPUT_TRAIL_MAX]; /* x, y, oldest first, wire units */
} fos_input_t;
_Static_assert(sizeof(fos_input_t) == FOS_INPUT_SIZE, "fos_input_t is pinned by FosInput in frameos/input_event.nim");

/* Hand one input event to the Nim dispatcher, as frameos_nim_send_event does
 * with JSON (the same lock, the same drain): main/fos_events.c's
 * fos_events_dispatch_input is the one caller. */
bool frameos_nim_send_input(uint32_t origin, const fos_input_t *input);

/* Provided by the firmware for the Nim side (logging hook). */
void frameos_nim_log_hook(const char *msg);

/* Recent-log ring (see frameos_nim_glue.c). Entries come back oldest-first;
 * each `line` is a strdup the caller must free. `timestamp` is epoch seconds
 * (values before ~1e9 mean the clock was not SNTP-synced yet). */
#define FOS_NIM_LOG_RING_CAP 128
typedef struct {
    double timestamp;
    char *line;
    /* Per-boot ring sequence, 1 for the first line logged; the cloud client
     * replays the lines its socket missed by it (fos_cloud.c). */
    uint32_t seq;
} frameos_log_entry_t;
size_t frameos_nim_log_recent(frameos_log_entry_t *out, size_t max);
/* Optional tap invoked with every structured log line (on the logging
 * task!) and its ring sequence. Used by the cloud client to forward logs
 * over its WebSocket; the tap must be cheap and never block. Pass NULL to
 * remove. */
void frameos_nim_set_log_tap(void (*tap)(const char *line, uint32_t seq));
/* Enable/disable backend log upload after network state changes. The baked
 * config still gates this; passing true has no effect when logs are disabled. */
void frameos_nim_set_log_upload_enabled(bool enabled);
/* Send queued Nim/runtime logs to the FrameOS backend, if enabled. */
void frameos_nim_flush_logs(void);
/* One batch of the same queue, each its own HTTP round trip. True when
 * another may follow. */
bool frameos_nim_flush_log_batch(void);

/* Outbound HTTP(S) for the Nim side (apps, frameos.fetchText in JS apps):
 * esp_http_client + cert bundle. Returns a malloc'd body (caller frees with
 * fos_nim_http_free), sets *out_status and *out_len. Transport and size
 * errors come back as status 0 with a short reason as the body ("Could not
 * connect to example.com"); NULL is reserved for allocation failures before
 * an error body can be made. */
uint8_t *fos_nim_http_request(const char *method, const char *url,
                              const void *body, size_t body_len,
                              const char *headers, size_t headers_len,
                              int timeout_ms, size_t max_bytes,
                              int *out_status, size_t *out_len);
void fos_nim_http_free(void *ptr);

/* Chunked variant: the body is returned as a malloc'd array of fixed-size
 * PSRAM chunks, so no download ever needs one large contiguous allocation.
 * Image decoders consume the chunks as segments. Free the array and its
 * buffers with fos_nim_http_free_chunks. Error semantics match
 * fos_nim_http_request (single status-0 chunk holding the reason). */
typedef struct {
    uint8_t *data;
    size_t len;
} fos_nim_http_chunk;

fos_nim_http_chunk *fos_nim_http_request_chunked(
                              const char *method, const char *url,
                              const void *body, size_t body_len,
                              const char *headers, size_t headers_len,
                              int timeout_ms, size_t max_bytes,
                              int *out_status, size_t *out_chunk_count);
void fos_nim_http_free_chunks(fos_nim_http_chunk *chunks, size_t count);

/* Spill-capable variant. Behaves exactly like fos_nim_http_request_chunked
 * until PSRAM buffering would breach the free-memory reserve; then, if a
 * spill directory has been registered (fos_nim_http_set_spill_dir) and both
 * out_spill_path/out_spill_len are non-NULL, the ENTIRE body is streamed to
 * a temp file instead of failing with an OOM error. On spill the returned
 * chunk array holds a single empty chunk, *out_spill_path is a malloc'd
 * path (free with fos_nim_http_free; the caller also owns deleting the
 * file) and *out_spill_len is the body size. Passing NULL spill out-params
 * disables spilling for that request. A non-NULL out_headers is a
 * zeroed buffer of FOS_NIM_HTTP_HEADERS_BYTES that gets the final response's
 * headers as "name: value\n" lines (frameos.httpRequest's `headers`; lines
 * past the buffer are dropped). The wasm runtime's fos_nim_http_request
 * fills the same block (tools/wasm/frameos_library.js). */
#define FOS_NIM_HTTP_HEADERS_BYTES 2048
fos_nim_http_chunk *fos_nim_http_request_chunked_spill(
                              const char *method, const char *url,
                              const void *body, size_t body_len,
                              const char *headers, size_t headers_len,
                              int timeout_ms, size_t max_bytes,
                              int *out_status, size_t *out_chunk_count,
                              char **out_spill_path, size_t *out_spill_len,
                              char *out_headers);

/* Registers where oversized HTTP bodies may spill (empty/NULL disables —
 * the boot default, keeping the feature off until the firmware wires it).
 * max_spill_bytes additionally caps a single spilled body, on top of the
 * request's own max_bytes; 0 = no extra cap (SD card). Intended wiring:
 * /srv/assets/.cache when the SD card mounts, else /state with a
 * small cap derived from its free space. Call from one task
 * before renders start; leftover http-spill-*.tmp files from a crash should
 * be swept at boot. */
void fos_nim_http_set_spill_dir(const char *dir, size_t max_spill_bytes);
/* Debug knob: force bodies to spill once `threshold` bytes are buffered,
 * even with PSRAM free (0 = off). Lets the spill decode path be validated
 * on frames that would otherwise never hit real memory pressure. */
void fos_nim_http_set_spill_force_bytes(size_t threshold);

/* Streaming GET: the caller pulls the body off the socket in pieces, so no
 * copy of it is ever buffered in PSRAM or spilled to flash. Same policy,
 * redirect and error handling as the buffering fetch. Returns NULL with a
 * diagnostic in err_buf on transport failure; an HTTP error status comes
 * back as an open stream with *out_status >= 400 (read the body for the
 * detail, or just close it). *out_content_length is -1 when the response
 * has no Content-Length. `out_url` (zeroed; length 0: not asked) as
 * fos_nim_http_stream_open_text's. */
typedef struct fos_nim_http_stream fos_nim_http_stream;
fos_nim_http_stream *fos_nim_http_stream_open(
    const char *url, const char *headers, size_t headers_len,
    int timeout_ms, int *out_status, int64_t *out_content_length,
    char *out_url, size_t out_url_len, char *err_buf, size_t err_buf_len);
/* > 0 bytes read, 0 at end of body, < 0 on a transport error. */
int fos_nim_http_stream_read(fos_nim_http_stream *stream, void *buf, size_t len);
void fos_nim_http_stream_close(fos_nim_http_stream *stream);
/* The same stream for a JS app's fetch(url, { onChunk }) (docs/async-js.md "A
 * response in pieces"): any method and body, and a gzip (or deflate) answer
 * inflated as it is read, so fos_nim_http_stream_read hands over the text
 * itself (the caller's headers ask for gzip; the inflater's 43 KB are in
 * PSRAM while the stream is open). `out_url` (zeroed) gets the URL the answer
 * came from when a redirect was followed, as esp_http_client renders it
 * (with its port) and with the Location's query, and stays "" when none was;
 * `out_headers` (FOS_NIM_HTTP_HEADERS_BYTES, zeroed) the answer's headers as
 * "name: value\n" lines, none longer than FOS_NIM_STREAM_HEADER_MAX (a
 * content security policy of 4 KB would push the content type out). */
#define FOS_NIM_STREAM_HEADER_MAX 256
fos_nim_http_stream *fos_nim_http_stream_open_text(
    const char *method, const char *url, const void *body, size_t body_len,
    const char *headers, size_t headers_len, int timeout_ms, int *out_status,
    char *out_url, size_t out_url_len, char *out_headers,
    char *err_buf, size_t err_buf_len);
/* Scene requests whose first connect was refused at once and retried
 * (the metrics line's httpConnectRetries, with the firmware's own). */
uint32_t fos_nim_http_connect_retries(void);

#ifdef __cplusplus
}
#endif
