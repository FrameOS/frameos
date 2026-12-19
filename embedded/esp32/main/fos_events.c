#include "fos_events.h"
#include "fos_restart.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_err.h"
#include "esp_system.h"

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "fos_client.h"
#include "fos_frontlight.h"
#include "fos_http.h"
#include "fos_input.h"
#include "fos_json_guard.h"
#include "fos_scenes.h"
#include "fos_sound.h"
#include "frameos_nim.h"

/* Deliberately IDF-light: FreeRTOS for the restart task and esp_restart() are
 * the only platform calls, and the payload is scanned without cJSON, so the
 * routing below is host-tested with a dozen stubs
 * (main/tests/test_fos_events_dispatch.c).
 *
 * Which task runs this: the render task for the schedule and the buttons, the
 * esp_http_server task for /event/<name>, the cloud WebSocket task for the
 * verbs, the console task for `event`. Everything the firmware does itself is
 * a flag, an event-group bit or a flash write — safe from any of them, and
 * none of it takes the Nim runtime lock. Only the hand-off to the scene does.
 */

#define FOS_EVENT_SCENE_ID_LEN 128
/* A restart that was asked for over a connection waits this long first, so the
 * HTTP response or the cloud ack gets onto the wire. */
#define FOS_EVENT_RESTART_DELAY_MS 750
/* The render task's own restart (a schedule entry) flushes the log upload and
 * gives it this long to leave — what fos_schedule.c always did. */
#define FOS_EVENT_RESTART_FLUSH_MS 1500

/* ------------------------------------------------------------ JSON, barely
 *
 * Two questions are asked of a payload here — "which scene?" and "is there a
 * state object?" — and both are about TOP-LEVEL members. The strstr() the HTTP
 * route used found `"sceneId"` anywhere, including inside the `state` the
 * scene is being handed. This walks the object's own members, string-aware,
 * and never recurses, so nesting depth costs no stack. */

static const char *skip_ws(const char *p)
{
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    return p;
}

/* `p` at the opening quote; returns just past the closing one, or NULL. */
static const char *skip_string(const char *p)
{
    p++;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1]) p++;
        p++;
    }
    return *p == '"' ? p + 1 : NULL;
}

/* `p` at the first character of a value; returns just past it, or NULL. */
static const char *skip_value(const char *p)
{
    if (*p == '"') return skip_string(p);
    if (*p == '{' || *p == '[') {
        int depth = 0;
        while (*p) {
            if (*p == '"') {
                p = skip_string(p);
                if (p == NULL) return NULL;
                continue;
            }
            if (*p == '{' || *p == '[') depth++;
            if (*p == '}' || *p == ']') {
                depth--;
                if (depth == 0) return p + 1;
            }
            p++;
        }
        return NULL;
    }
    while (*p && *p != ',' && *p != '}' && *p != ']' &&
           *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') {
        p++;
    }
    return p;
}

/* The value of top-level member `key` of the object in `json`, or NULL. */
static const char *top_level_value(const char *json, const char *key)
{
    if (json == NULL) return NULL;
    size_t key_len = strlen(key);
    const char *p = skip_ws(json);
    if (*p != '{') return NULL;
    p = skip_ws(p + 1);
    while (*p == '"') {
        const char *name = p + 1;
        const char *after_name = skip_string(p);
        if (after_name == NULL) return NULL;
        size_t name_len = (size_t)(after_name - 1 - name);
        p = skip_ws(after_name);
        if (*p != ':') return NULL;
        p = skip_ws(p + 1);
        if (name_len == key_len && memcmp(name, key, key_len) == 0) return p;
        p = skip_value(p);
        if (p == NULL) return NULL;
        p = skip_ws(p);
        if (*p != ',') return NULL;
        p = skip_ws(p + 1);
    }
    return NULL;
}

/* Copies the string at `value` (its opening quote). False for anything that is
 * not a non-empty string that fits; a scene id has no business carrying an
 * escape beyond \" \\ \/, so any other one fails the id instead of guessing. */
static bool copy_string_value(const char *value, char *out, size_t out_len)
{
    if (value == NULL || *value != '"' || out_len == 0) return false;
    size_t used = 0;
    const char *p = value + 1;
    while (*p && *p != '"') {
        if (*p == '\\') {
            p++;
            if (*p != '"' && *p != '\\' && *p != '/') return false;
        }
        if (used + 1 >= out_len) return false;
        out[used++] = *p++;
    }
    out[used] = '\0';
    return *p == '"' && used > 0;
}

static void json_escape_into(char *out, size_t out_len, const char *text)
{
    size_t used = 0;
    for (const unsigned char *p = (const unsigned char *)text; *p && used + 7 < out_len; p++) {
        if (*p == '"' || *p == '\\') {
            out[used++] = '\\';
            out[used++] = (char)*p;
        } else if (*p < 0x20) {
            used += (size_t)snprintf(out + used, out_len - used, "\\u%04x", (unsigned)*p);
        } else {
            out[used++] = (char)*p;
        }
    }
    out[used] = '\0';
}

/* ------------------------------------------------------------------- logs */

static void log_event_line(const char *event, fos_event_origin_t origin, const char *name,
                           const char *reason)
{
    char escaped[2 * FOS_CUSTOM_EVENT_MAX_NAME_LENGTH + 8];
    json_escape_into(escaped, sizeof(escaped), name);
    char line[384];
    int used = snprintf(line, sizeof(line),
                        "{\"event\":\"%s\",\"source\":\"esp32\",\"name\":\"%s\",\"origin\":\"%s\"",
                        event, escaped, fos_event_origin_name(origin));
    if (used < 0 || (size_t)used >= sizeof(line)) return;
    if (reason != NULL) {
        snprintf(line + used, sizeof(line) - (size_t)used, ",\"reason\":\"%s\"}", reason);
    } else {
        snprintf(line + used, sizeof(line) - (size_t)used, "}");
    }
    frameos_nim_log_hook(line);
}

/* --------------------------------------------------------- device commands */

static void restart_task(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(FOS_EVENT_RESTART_DELAY_MS));
    fos_restart_notice((const char *)arg);
    esp_restart();
}

/* One process here, so restarting the runtime and rebooting the board are the
 * same thing: a chip reset.
 *
 * On the render task (a schedule entry — the cloud-safe "automatic reboot") it
 * happens in place: nothing can start a render meanwhile, and that task has the
 * stack for the log upload, so the line that says why goes out first. Anywhere
 * else it is a short-lived task, for two reasons. The caller still has an
 * answer to send — the HTTP 200, the cloud ack — and returning is what lets it
 * out. And the log flush is an HTTP(S) POST that does not fit the 8-10 KB
 * stacks of the httpd, WebSocket and console tasks (nor belongs under the
 * runtime lock, when this runs as the Nim hook); the cloud's log tap has
 * carried the line already. */
static void restart_firmware(bool on_render_task, const char *notice)
{
    if (on_render_task) {
        fos_restart_notice(notice);
        frameos_nim_flush_logs();
        vTaskDelay(pdMS_TO_TICKS(FOS_EVENT_RESTART_FLUSH_MS));
        esp_restart();
        return;
    }
    if (xTaskCreate(restart_task, "fos_restart", FOS_RESTART_TASK_STACK, (void *)notice, 5, NULL) != pdPASS) {
        esp_restart();
    }
}

/* The device commands of the contract, as THIS host carries them out. Nothing
 * here calls into the Nim runtime: it also runs as the runtime's own hook,
 * under its lock (runtime_command below). */
static bool run_runtime_command(fos_event_origin_t origin, const char *command,
                                const char *payload, bool on_render_task)
{
    if (strcmp(command, FOS_EVENT_RELOAD) == 0) {
        log_event_line("event:reload", origin, command, NULL);
        fos_scenes_request_sync();
        fos_client_render_now();
        return true;
    }
    if (strcmp(command, FOS_EVENT_RESTART) == 0 || strcmp(command, FOS_EVENT_REBOOT) == 0) {
        log_event_line(strcmp(command, FOS_EVENT_REBOOT) == 0 ? "event:reboot" : "event:restart",
                       origin, command, NULL);
        restart_firmware(on_render_task,
                         strcmp(command, FOS_EVENT_REBOOT) == 0 ? "Rebooting..." : "Restarting...");
        return true;
    }
    if (strcmp(command, FOS_EVENT_UPLOAD_SCENES) == 0) {
        /* Stored and marked pending; the render task hot-loads it. The store
         * writes its own event:uploadScenes line, with the outcome. */
        if (fos_http_store_uploaded_scenes_payload(payload, strlen(payload)) != ESP_OK) {
            return false;
        }
        fos_client_render_now();
        return true;
    }
    if (strcmp(command, FOS_EVENT_VOICE_CHAT) == 0) {
        /* The one emit the button task acts on BEFORE the dispatcher could: a
         * key whose long press the frame's map binds to `voiceChat` starts
         * listening at the hold and is claimed, so its press never becomes
         * the `longPress` that would land here (fos_voice_binding.c). What
         * does land here is a rule on some other match (a role, a double
         * press): a session needs a held key to end on, so there is none. */
        log_event_line("event:unsupported", origin, command, "voice chat starts from a bound key held");
        return false;
    }
    if (strcmp(command, FOS_EVENT_TOGGLE_LIGHT) == 0) {
        int level = fos_frontlight_toggle();
        if (level < 0) {
            log_event_line("event:unsupported", origin, command, "no light on this board");
            return false;
        }
        char line[48];
        snprintf(line, sizeof(line), "{\"event\":\"frontlight\",\"level\":%d}", level);
        frameos_nim_log_hook(line);
        return true;
    }
    /* The frame's volume and mute (docs/audio.md "Commands": volumeUp,
     * volumeDown, setVolume, toggleMute): the rule is fos_volume.c's, the
     * keeping fos_sound.c's, which answers false for any other command. What
     * the runtime's hook
     * hands over comes as `scene` (runtime_command below), and a scene may
     * not say these (the dispatcher refused it there): it is a frame-map
     * rule's, whose own event line has the origin. */
    if (fos_sound_command(origin == FOS_ORIGIN_SCENE ? "eventMap" : fos_event_origin_name(origin), command,
                          payload)) {
        return true;
    }
    /* `metrics` (hosts.esp32: false): this firmware samples on its own clock
     * and ships the result with the logs; there is nothing to trigger. Also
     * where a device command a newer contract adds lands until it is written. */
    log_event_line("event:unsupported", origin, command, "not on this host");
    return false;
}

/* The Nim runtime's device-command hook (frameos_nim_set_runtime_command_hook):
 * a command that reached the dispatcher there — `metrics` from a scene, or
 * `restart` / `reboot` from the settings panel's frame page (origin `panel`,
 * logged by the dispatcher with it); everything else was refused there by its
 * origin. Runs on whatever task called into Nim, UNDER the runtime lock. */
static bool runtime_command(const char *command, const char *payload)
{
    return run_runtime_command(FOS_ORIGIN_SCENE, command,
                               payload && payload[0] ? payload : "{}", false);
}

void fos_events_init(void)
{
    frameos_nim_set_runtime_command_hook(runtime_command);
}

/* ---------------------------------------------------------- scene switches */

/* Switching is the firmware's: the scene may have to come off flash, and the
 * choice is persisted. fos_scenes_select() only queues (the render task does
 * the work on its next pass), so this answers at once from any task.
 *
 * `state` that rides along is the runtime's: it has to reach the scene once it
 * IS the current one. The Nim dispatcher does exactly that for a
 * `setCurrentScene` it is handed — it asks for the same switch through the
 * scene-select hook (the same id queued twice is one switch) and keeps the
 * state pending, or applies it right away when that scene is already showing,
 * which runs the scene's handlers. So the hand-over happens on the render task
 * (fos_events_defer from any other), which delivers waiting events before it
 * applies a queued switch: the pending state is in place when the scene
 * opens. A `direction` is the dispatcher's to resolve, on the render task
 * too. */
static bool defer_event(fos_event_origin_t origin, const char *name, const char *payload_json,
                        bool from_plane);

static fos_event_result_t set_current_scene(fos_event_origin_t origin, const char *payload, bool from_plane)
{
    char scene_id[FOS_EVENT_SCENE_ID_LEN];
    if (!copy_string_value(top_level_value(payload, "sceneId"), scene_id, sizeof(scene_id)) &&
        !copy_string_value(top_level_value(payload, "scene_id"), scene_id, sizeof(scene_id))) {
        /* No id but a `direction` (`next` / `prev`, docs/events.md): which
         * scene that is depends on the scene list's order, which the Nim
         * dispatcher resolves (its host's sceneOrder: the catalog) before it
         * asks for the switch through the scene-select hook — the same
         * fos_scenes_select as below, so the choice is persisted the same
         * way. Nothing to do here but hand it over and wake the render task,
         * which applies the queued selection. */
        char direction[16];
        if (!copy_string_value(top_level_value(payload, "direction"), direction, sizeof(direction)) ||
            !frameos_nim_available()) {
            return FOS_EVENT_FAILED;
        }
        if (!fos_client_on_render_task()) {
            return defer_event(origin, FOS_EVENT_SET_CURRENT_SCENE, payload, from_plane) ? FOS_EVENT_DONE
                                                                                          : FOS_EVENT_BUSY;
        }
        if (!frameos_nim_send_event(origin, FOS_EVENT_SET_CURRENT_SCENE, payload)) return FOS_EVENT_FAILED;
        fos_client_render_now();
        return FOS_EVENT_DONE;
    }
    if (fos_scenes_select(scene_id) != ESP_OK) return FOS_EVENT_FAILED;

    const char *state = top_level_value(payload, "state");
    if (state != NULL && *state == '{' && frameos_nim_available()) {
        if (fos_client_on_render_task()) {
            frameos_nim_send_event(origin, FOS_EVENT_SET_CURRENT_SCENE, payload);
        } else if (!defer_event(origin, FOS_EVENT_SET_CURRENT_SCENE, payload, from_plane)) {
            frameos_nim_log_hook("{\"event\":\"event:setCurrentScene:stateDropped\","
                                 "\"source\":\"esp32\",\"reason\":\"render task queue full\"}");
        }
    }
    fos_client_render_now();
    return FOS_EVENT_DONE;
}

/* --------------------------------------------------------- deferred events */

#define FOS_EVENTS_DEFERRED_MAX 16

typedef struct {
    fos_event_origin_t origin;
    bool from_plane; /* a verb of the frame's control plane (dispatch_event) */
    char name[FOS_CUSTOM_EVENT_MAX_NAME_LENGTH + 1];
    char *payload; /* malloc'd copy, NULL = {} */
} deferred_event_t;

static deferred_event_t s_deferred[FOS_EVENTS_DEFERRED_MAX];
static size_t s_deferred_count = 0;
static portMUX_TYPE s_deferred_lock = portMUX_INITIALIZER_UNLOCKED;

static bool defer_event(fos_event_origin_t origin, const char *name, const char *payload_json,
                        bool from_plane)
{
    if (name == NULL || name[0] == '\0' || strlen(name) > FOS_CUSTOM_EVENT_MAX_NAME_LENGTH) {
        return false;
    }
    char *payload = NULL;
    if (payload_json != NULL && payload_json[0] != '\0') {
        size_t len = strlen(payload_json);
        payload = malloc(len + 1);
        if (payload == NULL) return false;
        memcpy(payload, payload_json, len + 1);
    }
    bool coalesce = fos_event_spec(name)->coalesce_latest;
    bool queued = false;
    char *replaced = NULL;
    portENTER_CRITICAL(&s_deferred_lock);
    for (size_t i = 0; coalesce && i < s_deferred_count; i++) {
        deferred_event_t *slot = &s_deferred[i];
        if (slot->origin == origin && slot->from_plane == from_plane && strcmp(slot->name, name) == 0) {
            replaced = slot->payload;
            slot->payload = payload;
            queued = true;
            break;
        }
    }
    if (!queued && s_deferred_count < FOS_EVENTS_DEFERRED_MAX) {
        deferred_event_t *slot = &s_deferred[s_deferred_count++];
        slot->origin = origin;
        slot->from_plane = from_plane;
        snprintf(slot->name, sizeof(slot->name), "%s", name);
        slot->payload = payload;
        queued = true;
    }
    portEXIT_CRITICAL(&s_deferred_lock);
    free(replaced);
    if (!queued) {
        free(payload);
        log_event_line("event:dropped", origin, name, "render task queue full");
        return false;
    }
    fos_client_wake_for_events();
    return true;
}

bool fos_events_defer(fos_event_origin_t origin, const char *name, const char *payload_json)
{
    return defer_event(origin, name, payload_json, false);
}

static fos_event_result_t dispatch_event(fos_event_origin_t origin, const char *name,
                                         const char *payload_json, bool from_plane);

bool fos_events_deferred_pending(void)
{
    return s_deferred_count > 0;
}

bool fos_events_deliver_deferred(void)
{
    /* Render task only: it owns the runtime between renders, so the wait is
     * the dispatcher's own queue, never a render. What came of each event is
     * the Nim dispatcher's to log. */
    bool delivered_any = false;
    while (true) {
        deferred_event_t event;
        bool have = false;
        portENTER_CRITICAL(&s_deferred_lock);
        if (s_deferred_count > 0) {
            event = s_deferred[0];
            memmove(&s_deferred[0], &s_deferred[1], (s_deferred_count - 1) * sizeof(s_deferred[0]));
            s_deferred_count--;
            have = true;
        }
        portEXIT_CRITICAL(&s_deferred_lock);
        if (!have) break;
        /* Rendered on the server since it was queued, this relays it. */
        fos_event_result_t result = dispatch_event(event.origin, event.name, event.payload, event.from_plane);
        free(event.payload);
        if (result == FOS_EVENT_DONE) delivered_any = true;
    }
    return delivered_any;
}

/* ------------------------------------------------- rendered on the server */

/* A frame rendered on its control plane (docs/server-rendering.md "Keys,
 * touch and the schedule") runs no scene, so what a scene here would have
 * heard goes to the plane with the next render pull, from the frame's own
 * producers: its keys and its glass, its schedule, its HTTP API. What the
 * plane said itself (a cloud verb, a backend command) is the plane's already:
 * it asks for the pull and nothing more. The console speaks for the runtime
 * here (`system`), which the plane does not take from a frame. */
#define RELAYED_ORIGINS (FOS_ORIGIN_DRIVER | FOS_ORIGIN_SCHEDULE | FOS_ORIGIN_HTTP_WRITE | FOS_ORIGIN_HTTP_ADMIN)

static fos_event_result_t dispatch_remote(fos_event_origin_t origin, const char *name,
                                          const char *payload, bool from_plane)
{
    /* The backlight is the board's, whoever runs the scene: an LCD goes
     * dark here, and the scene on the plane still hears it. */
    if (strcmp(name, FOS_EVENT_TURN_ON) == 0) fos_client_set_display_power(1);
    else if (strcmp(name, FOS_EVENT_TURN_OFF) == 0) fos_client_set_display_power(0);
    else if (strcmp(name, FOS_EVENT_TOGGLE_SCREEN) == 0) fos_client_set_display_power(-1);

    if (from_plane || origin == FOS_ORIGIN_CLOUD) {
        fos_client_render_now();
        return FOS_EVENT_DONE;
    }
    if ((origin & RELAYED_ORIGINS) == 0) {
        log_event_line("event:unsupported", origin, name, "not on this host");
        return FOS_EVENT_FAILED;
    }
    /* A pointer pressed over HTTP is open before its down is in the relay:
     * the render task, in a pass already, must not find the down without
     * the press that keeps it waiting for the lift. */
    bool http = (origin & (FOS_ORIGIN_HTTP_WRITE | FOS_ORIGIN_HTTP_ADMIN)) != 0;
    bool pressing = strcmp(name, FOS_EVENT_POINTER_DOWN) == 0 || strcmp(name, FOS_EVENT_POINTER_MOVE) == 0;
    if (http && pressing) fos_client_http_press(true);
    if (!fos_client_relay_event(fos_event_origin_name(origin), name, payload)) {
        if (http && pressing) fos_client_http_press(false);
        /* A payload that is not one JSON object, or bigger than a pull may
         * carry: the producer hears it (an HTTP 400, a console error). */
        log_event_line("event:dropped", origin, name, "not relayable");
        return FOS_EVENT_FAILED;
    }
    /* A key or a finger goes once the gesture is decided (the render task
     * waits out a double-press window, a hold, a finger on the glass), and so
     * does a pointer pressed over HTTP, until its lift; a schedule entry or
     * another HTTP event is somebody asking now. */
    if (http && (strcmp(name, FOS_EVENT_POINTER_UP) == 0 || strcmp(name, FOS_EVENT_POINTER_CANCEL) == 0)) {
        fos_client_http_press(false);
    }
    if (origin == FOS_ORIGIN_DRIVER || (http && pressing)) {
        fos_client_wake_for_events();
    } else {
        fos_client_render_now();
    }
    return FOS_EVENT_DONE;
}

/* ---------------------------------------------------------------- dispatch */

fos_event_result_t fos_events_dispatch(fos_event_origin_t origin, const char *name,
                                       const char *payload_json)
{
    return dispatch_event(origin, name, payload_json, false);
}

fos_event_result_t fos_events_dispatch_mapped(const char *name, int rule, const char *emit, const char *as_json)
{
    char escaped_name[2 * FOS_CUSTOM_EVENT_MAX_NAME_LENGTH + 8];
    char escaped_emit[2 * FOS_CUSTOM_EVENT_MAX_NAME_LENGTH + 8];
    json_escape_into(escaped_name, sizeof(escaped_name), name);
    json_escape_into(escaped_emit, sizeof(escaped_emit), emit);
    const char *as = as_json && as_json[0] ? as_json : "{}";
    char line[384];
    int used = snprintf(line, sizeof(line),
                        "{\"event\":\"event:mapped\",\"source\":\"esp32\",\"name\":\"%s\",\"scope\":\"frame\","
                        "\"rule\":%d,\"as\":%s,\"emit\":\"%s\"}",
                        escaped_name, rule, as, escaped_emit);
    if (used > 0 && (size_t)used < sizeof(line)) frameos_nim_log_hook(line);
    return dispatch_event(FOS_ORIGIN_EVENT_MAP, emit, as, false);
}

fos_event_result_t fos_events_dispatch_from_plane(fos_event_origin_t origin, const char *name,
                                                  const char *payload_json)
{
    return dispatch_event(origin, name, payload_json, true);
}

static fos_event_result_t dispatch_event(fos_event_origin_t origin, const char *name,
                                         const char *payload_json, bool from_plane)
{
    if (name == NULL || name[0] == '\0') return FOS_EVENT_FAILED;
    const char *payload = payload_json && payload_json[0] ? payload_json : "{}";

    /* Who may say what is the contract's (docs/events-contract.json), asked
     * here of every origin, once. A custom event from an origin a scene opts
     * into (a schedule, the cloud) passes: whether the scene showing declared
     * it is the Nim dispatcher's to say, and it logs its own refusal. */
    if (!fos_event_origin_may_emit(origin, name)) {
        log_event_line("event:refused", origin, name, "origin");
        return FOS_EVENT_REFUSED;
    }
    /* Whoever reads the payload next recurses once per level of it (the
     * runtime's JSON reader, the relay): one nested deeper than any FrameOS
     * payload is nobody's event, from any producer (fos_json_guard.h). */
    if (!fos_json_depth_ok(payload, strlen(payload), FOS_JSON_MAX_DEPTH)) {
        log_event_line("event:dropped", origin, name, "nested too deep");
        return FOS_EVENT_FAILED;
    }

    /* The firmware's own: no runtime lock, done when this returns. `render`
     * is a request — the scene hears "render" from the render pass. From
     * outside the scene it is somebody asking, and every embedded scene runs
     * (the same rule as event_loop.nim's). */
    if (strcmp(name, FOS_EVENT_RENDER) == 0) {
        if (origin == FOS_ORIGIN_SCENE || origin == FOS_ORIGIN_SYSTEM) {
            fos_client_render_now();
        } else {
            fos_client_render_fresh();
        }
        return FOS_EVENT_DONE;
    }
    /* Everything below that is not the firmware's own command is a scene's
     * to hear, and the scene is on the plane. */
    if (!fos_event_is_device_command(name) && !fos_client_renders_locally()) {
        return dispatch_remote(origin, name, payload, from_plane);
    }
    if (strcmp(name, FOS_EVENT_SET_CURRENT_SCENE) == 0) {
        return set_current_scene(origin, payload, from_plane);
    }
    if (fos_event_is_device_command(name)) {
        /* Of the producers only the schedule runs on the render task AND may
         * say a command (a button press may not). */
        return run_runtime_command(origin, name, payload, origin == FOS_ORIGIN_SCHEDULE)
                   ? FOS_EVENT_DONE : FOS_EVENT_FAILED;
    }

    /* Everything a scene hears: input, custom events, setSceneState, turnOn /
     * turnOff. The Nim dispatcher queues it, drains the queue and applies the
     * contract's render rule, running the scene's handlers as it goes, so it
     * runs on the render task alone (fos_events_defer); all that is left to
     * do here is pass the render request on. */
    if (!frameos_nim_available()) return FOS_EVENT_FAILED;
    if (!fos_client_on_render_task()) {
        return defer_event(origin, name, payload, from_plane) ? FOS_EVENT_DONE : FOS_EVENT_BUSY;
    }
    bool delivered = frameos_nim_send_event(origin, name, payload);
    if (frameos_nim_render_requested()) fos_client_render_for_scene();
    return delivered ? FOS_EVENT_DONE : FOS_EVENT_FAILED;
}

fos_event_result_t fos_events_dispatch_input(fos_event_origin_t origin, const fos_input_t *input)
{
    const char *name = fos_input_name(input);
    if (name == NULL) return FOS_EVENT_FAILED;
    if ((FOS_EVENT_SPECS[input->event].origins & origin) == 0) {
        log_event_line("event:refused", origin, name, "origin");
        return FOS_EVENT_REFUSED;
    }
    if (!fos_client_renders_locally() || !fos_client_on_render_task()) {
        /* Leaving the render task: the plane's pull or the render task's
         * queue carries text, and the JSON road is the one that takes it. */
        char payload[FOS_INPUT_JSON_MAX];
        if (fos_input_json(input, payload, sizeof(payload)) < 0) {
            log_event_line("event:dropped", origin, name, "too big");
            return FOS_EVENT_FAILED;
        }
        return dispatch_event(origin, name, payload, false);
    }
    if (!frameos_nim_available()) return FOS_EVENT_FAILED;
    bool delivered = frameos_nim_send_input(origin, input);
    if (frameos_nim_render_requested()) fos_client_render_for_scene();
    return delivered ? FOS_EVENT_DONE : FOS_EVENT_FAILED;
}
