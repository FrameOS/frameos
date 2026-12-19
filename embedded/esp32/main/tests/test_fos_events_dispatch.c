/* Host test of fos_events.c, the firmware's one routing function for scene
 * events: who may say what (the contract's allow-list), what the firmware does
 * itself without the Nim runtime (render, scene switches, device commands),
 * what is handed to the scene, and that only the render task hands it over
 * (any other task queues it for the render task). The firmware
 * functions it calls are the stubs below, which only take notes; FreeRTOS and
 * esp_restart() come from main/tests/host_shim.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain -Imain/tests/host_shim \
 *      -Icomponents/frameos_nim/include -Icomponents/frameos_display/include \
 *      main/fos_events.c main/fos_events_gen.c main/fos_input.c main/fos_json_guard.c \
 *      main/tests/test_fos_events_dispatch.c -o t && ./t
 *
 * Run by backend/app/tasks/tests/test_esp32_events_contract.py.
 */
#include <stdio.h>
#include <string.h>

#include "fos_events.h"

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "fos_client.h"
#include "fos_http.h"
#include "fos_scenes.h"
#include "frameos_nim.h"

/* ------------------------------------------------------------------ notes */

static struct {
    int renders;
    int fresh_renders;
    int scene_renders; /* of renders, the scene's own (its render rule) */
    int wakes;
    int syncs;
    int selects;
    char selected[128];
    int stores;
    char stored[256];
    esp_err_t store_result;
    bool nim_available;
    bool nim_result;
    bool nim_busy;
    bool nim_render_requested;
    int nim_sends;
    int nim_inputs; /* frameos_nim_send_input calls */
    fos_input_t nim_input;
    int nim_render_polls;
    uint32_t nim_origin;
    char nim_event[96];
    char nim_payload[256];
    char nim_history[1024]; /* every send, "event payload" a line */
    int nim_timeout;
    bool on_render_task;
    int flushes;
    int restarts;
    int notices; /* fos_restart_notice calls */
    char notice[32];
    void *task_arg;
    int delays;
    uint32_t last_delay;
    int tasks;
    BaseType_t task_result;
    TaskFunction_t task;
    int logs;
    char log[512];
    char all_logs[2048];
    bool (*hook)(const char *command, const char *payload_json);
    bool remote;       /* rendered on the server: fos_client_renders_locally() is false */
    bool relay_result;
    int relays;
    char relayed[1024]; /* every relayed event, "origin name payload" a line */
    int display_power_calls;
    int display_power;
    int http_presses; /* fos_client_http_press(true) calls */
    int http_lifts;   /* fos_client_http_press(false) calls */
    int light;        /* the board's light, -1 for none */
    int sound_commands; /* fos_sound_command calls */
    char sound[192];    /* the last one, "origin command payload" */
} n;

static void reset(void)
{
    bool (*hook)(const char *, const char *) = n.hook;
    /* Whatever a test left queued for the render task goes first. */
    n.on_render_task = true;
    n.nim_available = true;
    fos_events_deliver_deferred();
    memset(&n, 0, sizeof(n));
    n.hook = hook;
    n.nim_available = true;
    n.nim_result = true;
    n.on_render_task = true;
    n.task_result = pdPASS;
    n.store_result = ESP_OK;
    n.relay_result = true;
}

void fos_client_render_now(void) { n.renders++; }
void fos_client_render_fresh(void) { n.renders++; n.fresh_renders++; }
void fos_client_render_for_scene(void) { n.renders++; n.scene_renders++; }
void fos_client_wake_for_events(void) { n.wakes++; }
bool fos_client_on_render_task(void) { return n.on_render_task; }
bool fos_client_renders_locally(void) { return !n.remote; }

bool fos_client_relay_event(const char *origin, const char *name, const char *payload_json)
{
    n.relays++;
    size_t used = strlen(n.relayed);
    snprintf(n.relayed + used, sizeof(n.relayed) - used, "%s %s %s\n", origin, name,
             payload_json ? payload_json : "(null)");
    return n.relay_result;
}

void fos_client_http_press(bool down)
{
    if (down) n.http_presses++;
    else n.http_lifts++;
}

void fos_client_set_display_power(int on)
{
    n.display_power_calls++;
    n.display_power = on;
}
int fos_frontlight_toggle(void) { return n.light < 0 ? -1 : (n.light = n.light ? 0 : 50); }
void fos_scenes_request_sync(void) { n.syncs++; }

bool fos_sound_command(const char *origin, const char *command, const char *payload_json)
{
    /* fos_sound.c answers false for anything but the four volume commands. */
    if (strcmp(command, "volumeUp") != 0 && strcmp(command, "volumeDown") != 0 &&
        strcmp(command, "setVolume") != 0 && strcmp(command, "toggleMute") != 0) {
        return false;
    }
    n.sound_commands++;
    snprintf(n.sound, sizeof(n.sound), "%s %s %s", origin, command, payload_json ? payload_json : "(null)");
    return true;
}

esp_err_t fos_scenes_select(const char *scene_id)
{
    n.selects++;
    snprintf(n.selected, sizeof(n.selected), "%s", scene_id ? scene_id : "");
    return scene_id && scene_id[0] ? ESP_OK : ESP_ERR_INVALID_ARG;
}

esp_err_t fos_http_store_uploaded_scenes_payload(const char *body, size_t len)
{
    n.stores++;
    snprintf(n.stored, sizeof(n.stored), "%.*s", (int)len, body);
    return n.store_result;
}

bool frameos_nim_available(void) { return n.nim_available; }

bool frameos_nim_send_event_wait(uint32_t origin, const char *event, const char *payload_json,
                                 int timeout_ms, bool *busy)
{
    n.nim_timeout = timeout_ms;
    if (busy) *busy = n.nim_busy;
    if (n.nim_busy) return false;
    n.nim_sends++;
    n.nim_origin = origin;
    snprintf(n.nim_event, sizeof(n.nim_event), "%s", event);
    snprintf(n.nim_payload, sizeof(n.nim_payload), "%s", payload_json ? payload_json : "(null)");
    size_t used = strlen(n.nim_history);
    snprintf(n.nim_history + used, sizeof(n.nim_history) - used, "%s %s\n", event, n.nim_payload);
    return n.nim_result;
}

bool frameos_nim_send_event(uint32_t origin, const char *event, const char *payload_json)
{
    return frameos_nim_send_event_wait(origin, event, payload_json, -1, NULL);
}

bool frameos_nim_send_input(uint32_t origin, const fos_input_t *input)
{
    n.nim_inputs++;
    n.nim_origin = origin;
    n.nim_input = *input;
    return n.nim_result;
}

bool frameos_nim_render_requested(void)
{
    n.nim_render_polls++;
    return n.nim_render_requested;
}

void frameos_nim_log_hook(const char *msg)
{
    n.logs++;
    snprintf(n.log, sizeof(n.log), "%s", msg);
    size_t used = strlen(n.all_logs);
    snprintf(n.all_logs + used, sizeof(n.all_logs) - used, "%s\n", msg);
}

void frameos_nim_flush_logs(void) { n.flushes++; }

void frameos_nim_set_runtime_command_hook(bool (*hook)(const char *command, const char *payload_json))
{
    n.hook = hook;
}

BaseType_t xTaskCreate(TaskFunction_t task, const char *name, uint32_t stack_depth, void *arg,
                       UBaseType_t priority, TaskHandle_t *handle)
{
    (void)name; (void)stack_depth; (void)priority; (void)handle;
    n.tasks++;
    n.task = task;
    n.task_arg = arg;
    return n.task_result;
}

void vTaskDelay(TickType_t ticks)
{
    n.delays++;
    n.last_delay = ticks;
}

void esp_restart(void) { n.restarts++; }
void fos_restart_notice(const char *text)
{
    n.notices++;
    strncpy(n.notice, text ? text : "", sizeof(n.notice) - 1);
}

/* ------------------------------------------------------------------ checks */

static int failures = 0;
static int checks = 0;

#define CHECK(cond) do { \
        checks++; \
        if (!(cond)) { \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
            failures++; \
        } \
    } while (0)

static void test_allow_list(void)
{
    /* A button press may not reboot the frame. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_DRIVER, "reboot", "{}") == FOS_EVENT_REFUSED);
    CHECK(n.restarts == 0 && n.tasks == 0 && n.nim_sends == 0);
    CHECK(n.logs == 1);
    CHECK(strcmp(n.log, "{\"event\":\"event:refused\",\"source\":\"esp32\",\"name\":\"reboot\","
                        "\"origin\":\"driver\",\"reason\":\"origin\"}") == 0);

    /* The frame access key may not reload; the admin may. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "reload", NULL) == FOS_EVENT_REFUSED);
    CHECK(n.syncs == 0 && n.renders == 0);
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "reload", NULL) == FOS_EVENT_DONE);
    CHECK(n.syncs == 1 && n.renders == 1 && n.nim_sends == 0);

    /* A schedule may not replace the installed scenes; nobody but the device
     * itself and an admin says `open`. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "uploadScenes", "[]") == FOS_EVENT_REFUSED);
    CHECK(n.stores == 0);
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "open", "{}") == FOS_EVENT_REFUSED);
    CHECK(n.nim_sends == 0);

    /* The refused name goes into a JSON log line: escaped, and bounded. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, NULL, "{}") == FOS_EVENT_FAILED);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "", "{}") == FOS_EVENT_FAILED);
    CHECK(n.logs == 0);
}

static void test_refused_name_is_escaped(void)
{
    /* No origin is refused a custom name outright except by being unknown to
     * the table, so go through an origin that has no bit in any row. */
    reset();
    CHECK(fos_events_dispatch((fos_event_origin_t)0, "say\"hi\"\\\n", "{}") == FOS_EVENT_REFUSED);
    CHECK(strstr(n.log, "\"name\":\"say\\\"hi\\\"\\\\\\u000a\"") != NULL);
    CHECK(strstr(n.log, "\"origin\":\"unknown\"") != NULL);

    char long_name[400];
    memset(long_name, '"', sizeof(long_name) - 1);
    long_name[sizeof(long_name) - 1] = '\0';
    reset();
    CHECK(fos_events_dispatch((fos_event_origin_t)0, long_name, "{}") == FOS_EVENT_REFUSED);
    CHECK(n.logs == 1 && strlen(n.log) < 384);
    CHECK(n.log[strlen(n.log) - 1] == '}');
}

static void test_render(void)
{
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "render", NULL) == FOS_EVENT_DONE);
    CHECK(n.renders == 1 && n.nim_sends == 0 && n.nim_render_polls == 0);
    /* Also on a thin-client build: a render is the firmware's. */
    reset();
    n.nim_available = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "render", "{}") == FOS_EVENT_DONE);
    CHECK(n.renders == 1);
    /* Somebody outside the scene asking renders every embedded scene anew;
     * the scene's own request and the runtime's do not (event_loop.nim). */
    CHECK(n.fresh_renders == 1);
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCENE, "render", "{}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch(FOS_ORIGIN_SYSTEM, "render", "{}") == FOS_EVENT_DONE);
    CHECK(n.renders == 2 && n.fresh_renders == 0);
}

static void test_set_current_scene(void)
{
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "setCurrentScene", "{\"sceneId\":\"abc\"}") == FOS_EVENT_DONE);
    CHECK(n.selects == 1 && strcmp(n.selected, "abc") == 0 && n.renders == 1);
    CHECK(n.nim_sends == 0); /* no state: the runtime is not involved */

    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "setCurrentScene", " { \"scene_id\" : \"snake\" } ") == FOS_EVENT_DONE);
    CHECK(strcmp(n.selected, "snake") == 0);

    /* No id, an empty one, not a string, not an object: nothing switches. */
    const char *bad[] = {"{}", "{\"sceneId\":\"\"}", "{\"sceneId\":7}", "[\"sceneId\",\"x\"]",
                         "{\"sceneId\":\"a\\u0041\"}", "{\"sceneId\":\"unterminated", "nonsense"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        reset();
        CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "setCurrentScene", bad[i]) == FOS_EVENT_FAILED);
        CHECK(n.selects == 0 && n.renders == 0 && n.nim_sends == 0);
    }

    /* The id is the payload's OWN member — not one inside the state it hands
     * over, in a string, or under another key. */
    reset();
    const char *nested = "{\"state\":{\"sceneId\":\"inner\",\"list\":[\"}\",{\"sceneId\":\"deeper\"}]},"
                         "\"note\":\"\\\"sceneId\\\":\\\"quoted\\\"\",\"sceneId\":\"outer\"}";
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setCurrentScene", nested) == FOS_EVENT_DONE);
    CHECK(strcmp(n.selected, "outer") == 0);
    /* …and the state rides to the runtime: whole event, the caller's origin,
     * before the render is asked for. */
    CHECK(n.nim_sends == 1 && n.nim_origin == FOS_ORIGIN_CLOUD);
    CHECK(strcmp(n.nim_event, "setCurrentScene") == 0 && strcmp(n.nim_payload, nested) == 0);
    CHECK(n.nim_timeout == -1);
    CHECK(n.renders == 1 && n.nim_render_polls == 0);

    /* From another task (the cloud's, HTTP's): the switch is queued at once,
     * the state waits for the render task, which hands it over (and queues
     * the same switch again, one switch). */
    reset();
    n.on_render_task = false;
    const char *with_state = "{\"sceneId\":\"a\",\"state\":{\"n\":1}}";
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setCurrentScene", with_state) == FOS_EVENT_DONE);
    CHECK(n.selects == 1 && n.renders == 1 && n.nim_sends == 0 && n.wakes == 1);
    CHECK(fos_events_deferred_pending());
    n.on_render_task = true;
    CHECK(fos_events_deliver_deferred());
    CHECK(n.nim_sends == 1 && n.nim_origin == FOS_ORIGIN_CLOUD && strcmp(n.nim_payload, with_state) == 0);
    CHECK(n.selects == 2 && strcmp(n.selected, "a") == 0 && !fos_events_deferred_pending());

    /* The render task's queue full: the scene still switches, the log says
     * what was lost. */
    reset();
    n.on_render_task = false;
    for (int i = 0; i < 16; i++) {
        CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "button", "{}") == FOS_EVENT_DONE);
    }
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setCurrentScene", with_state) == FOS_EVENT_DONE);
    CHECK(n.selects == 1 && n.renders == 1 && n.nim_sends == 0);
    CHECK(strstr(n.log, "event:setCurrentScene:stateDropped") != NULL);

    /* `state` that is not an object is not state; a thin client has nobody to
     * hand it to. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setCurrentScene", "{\"sceneId\":\"a\",\"state\":null}") == FOS_EVENT_DONE);
    CHECK(n.nim_sends == 0);
    reset();
    n.nim_available = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setCurrentScene", "{\"sceneId\":\"a\",\"state\":{}}") == FOS_EVENT_DONE);
    CHECK(n.nim_sends == 0 && n.selects == 1);

    /* An id that does not fit is refused, not truncated into another scene's. */
    char big[300];
    memset(big, 'x', sizeof(big));
    memcpy(big, "{\"sceneId\":\"", 12);
    memcpy(big + sizeof(big) - 3, "\"}", 3);
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setCurrentScene", big) == FOS_EVENT_FAILED);
    CHECK(n.selects == 0);

    /* `direction` instead of an id (docs/events.md): the Nim dispatcher
     * resolves which scene is next from the scene order and queues the
     * switch itself through the select hook — the firmware selects nothing
     * here, hands the whole event over as it came, and wakes the render
     * task that applies the queued selection. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "setCurrentScene", "{\"direction\":\"next\"}") == FOS_EVENT_DONE);
    CHECK(n.selects == 0 && n.renders == 1);
    CHECK(n.nim_sends == 1 && n.nim_origin == FOS_ORIGIN_HTTP_WRITE && n.nim_timeout == -1);
    CHECK(strcmp(n.nim_event, "setCurrentScene") == 0 && strcmp(n.nim_payload, "{\"direction\":\"next\"}") == 0);
    /* From another task the dispatcher resolves it on the render task. */
    reset();
    n.on_render_task = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "setCurrentScene", "{\"direction\":\"next\"}") == FOS_EVENT_DONE);
    CHECK(n.nim_sends == 0 && n.renders == 0 && n.selects == 0);
    n.on_render_task = true;
    CHECK(fos_events_deliver_deferred());
    CHECK(n.nim_sends == 1 && n.renders == 1 && strcmp(n.nim_payload, "{\"direction\":\"next\"}") == 0);
    /* A direction the runtime refuses, or no runtime at all: nothing switches. */
    reset();
    n.nim_result = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "setCurrentScene", "{\"direction\":\"sideways\"}") == FOS_EVENT_FAILED);
    CHECK(n.selects == 0 && n.renders == 0);
    reset();
    n.nim_available = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "setCurrentScene", "{\"direction\":\"prev\"}") == FOS_EVENT_FAILED);
    CHECK(n.nim_sends == 0 && n.selects == 0);
    /* A direction that is not a string is no direction. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "setCurrentScene", "{\"direction\":1}") == FOS_EVENT_FAILED);
    CHECK(n.nim_sends == 0);
}

static void test_restart(void)
{
    /* The schedule runs on the render task: in place, log upload first. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "reboot", "{}") == FOS_EVENT_DONE);
    CHECK(n.flushes == 1 && n.delays == 1 && n.last_delay == 1500 && n.restarts == 1 && n.tasks == 0);
    /* The panel says so first (fos_restart.h). */
    CHECK(n.notices == 1 && strcmp(n.notice, "Rebooting...") == 0);
    CHECK(strstr(n.all_logs, "\"event\":\"event:reboot\"") != NULL);
    CHECK(strstr(n.all_logs, "\"origin\":\"schedule\"") != NULL);

    /* Anyone with an answer still to send: a task, after a moment, and no
     * HTTP log upload on a small stack. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "restart", NULL) == FOS_EVENT_DONE);
    CHECK(n.tasks == 1 && n.restarts == 0 && n.flushes == 0 && n.delays == 0);
    CHECK(n.task != NULL);
    CHECK(n.notices == 0);
    if (n.task != NULL) n.task(n.task_arg);
    CHECK(n.delays == 1 && n.last_delay == 750 && n.restarts == 1);
    CHECK(n.notices == 1 && strcmp(n.notice, "Restarting...") == 0);

    /* No task to be had: restart anyway. */
    reset();
    n.task_result = pdFAIL;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "reboot", NULL) == FOS_EVENT_DONE);
    CHECK(n.restarts == 1);
}

static void test_other_commands(void)
{
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "uploadScenes", "{\"scenes\":[]}") == FOS_EVENT_DONE);
    CHECK(n.stores == 1 && strcmp(n.stored, "{\"scenes\":[]}") == 0 && n.renders == 1);

    reset();
    n.store_result = ESP_FAIL;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "uploadScenes", "[]") == FOS_EVENT_FAILED);
    CHECK(n.stores == 1 && n.renders == 0);

    /* `metrics` is not on this host: said so, and never sent to a scene. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "metrics", NULL) == FOS_EVENT_FAILED);
    CHECK(n.nim_sends == 0 && strstr(n.log, "event:unsupported") != NULL);

    /* The light goes on and off with nothing drawn and no scene told; a
     * board without one says so. An event map or the console says it, never
     * the API. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SYSTEM, "toggleLight", NULL) == FOS_EVENT_DONE);
    CHECK(n.light == 50 && n.renders == 0 && n.nim_sends == 0);
    CHECK(strcmp(n.log, "{\"event\":\"frontlight\",\"level\":50}") == 0);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "toggleLight", NULL) == FOS_EVENT_REFUSED);
    CHECK(n.light == 50);
    reset();
    n.light = -1;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SYSTEM, "toggleLight", NULL) == FOS_EVENT_FAILED);
    CHECK(strstr(n.log, "event:unsupported") && strstr(n.log, "no light on this board"));

    /* The volume (docs/audio.md "Commands"): the firmware's own, kept by
     * fos_sound.c, with the origin that said it and nothing drawn. A scene
     * may not say it; the API and the schedule may. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "volumeUp", "{\"step\":5}") == FOS_EVENT_DONE);
    CHECK(n.sound_commands == 1 && strcmp(n.sound, "http:write volumeUp {\"step\":5}") == 0);
    CHECK(n.renders == 0 && n.nim_sends == 0);
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "setVolume", "{\"muted\":true}") == FOS_EVENT_DONE);
    CHECK(strcmp(n.sound, "schedule setVolume {\"muted\":true}") == 0);
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCENE, "toggleMute", NULL) == FOS_EVENT_REFUSED);
    CHECK(n.sound_commands == 0);
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "volumeDown", NULL) == FOS_EVENT_REFUSED);
    CHECK(n.sound_commands == 0);
}

static void test_scene_events(void)
{
    /* Unbounded: delivered, then the scene's render request is passed on. */
    reset();
    n.nim_render_requested = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_DRIVER, "button", "{\"label\":\"A\"}") == FOS_EVENT_DONE);
    CHECK(n.nim_sends == 1 && n.nim_origin == FOS_ORIGIN_DRIVER && n.nim_timeout == -1);
    CHECK(strcmp(n.nim_event, "button") == 0 && strcmp(n.nim_payload, "{\"label\":\"A\"}") == 0);
    CHECK(n.nim_render_polls == 1 && n.renders == 1 && n.wakes == 0);
    /* The scene's own ask, not somebody's: a burst's frame (fos_animation.h). */
    CHECK(n.scene_renders == 1);

    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "setSceneState", NULL) == FOS_EVENT_DONE);
    CHECK(strcmp(n.nim_payload, "{}") == 0 && n.renders == 0);

    /* The dispatcher's "came to nothing" is the caller's FAILED. */
    reset();
    n.nim_result = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "turnOn", "{}") == FOS_EVENT_FAILED);

    /* A payload nested deeper than any FrameOS payload reaches nobody: the
     * runtime's reader recurses once per level, and so does the relay. As
     * deep as the limit passes. */
    {
        char deep[2 * 40 + 16];
        for (int depth = 32; depth <= 33; depth++) {
            size_t at = 0;
            at += (size_t)snprintf(deep + at, sizeof(deep) - at, "{\"a\":");
            for (int i = 1; i < depth; i++) deep[at++] = '[';
            for (int i = 1; i < depth; i++) deep[at++] = ']';
            deep[at++] = '}';
            deep[at] = '\0';
            reset();
            fos_event_result_t result = fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "setSceneState", deep);
            if (depth == 32) {
                CHECK(result == FOS_EVENT_DONE && n.nim_sends == 1);
            } else {
                CHECK(result == FOS_EVENT_FAILED && n.nim_sends == 0);
                CHECK(strstr(n.log, "event:dropped") != NULL && strstr(n.log, "nested too deep") != NULL);
            }
        }
        /* On a frame rendered on its plane it is not relayed either. */
        reset();
        n.remote = true;
        CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "setSceneState", deep) == FOS_EVENT_FAILED);
        CHECK(n.relays == 0);
    }

    /* A custom event from a schedule or the cloud is the scene's to allow: it
     * reaches the Nim dispatcher, stamped, and is not refused here. */
    reset();
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "morningBriefing", "{}") == FOS_EVENT_DONE);
    CHECK(n.nim_sends == 1 && n.nim_origin == FOS_ORIGIN_SCHEDULE && n.logs == 0);

    /* Scene code runs on the render task alone: from any other task (HTTP,
     * the cloud, the console) the event waits for it, the render task is
     * woken, and `done` means queued. The first /event/pointerMove sent over
     * HTTP compiled the scene's JS app on the 8 KB HTTP task and crashed the
     * frame (2026-10-26). */
    reset();
    n.on_render_task = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "pointerMove", "{\"x\":1}") == FOS_EVENT_DONE);
    CHECK(n.nim_sends == 0 && n.wakes == 1 && n.nim_render_polls == 0);
    /* A newer move from the same origin replaces the waiting one (the
     * contract's `coalesce: latest`); a button does not, and keeps its place. */
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "button", "{\"label\":\"A\"}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "pointerMove", "{\"x\":2}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setSceneState", "{}") == FOS_EVENT_DONE);
    CHECK(n.nim_sends == 0);
    n.on_render_task = true;
    n.nim_render_requested = true;
    CHECK(fos_events_deliver_deferred());
    CHECK(n.nim_sends == 3);
    CHECK(strcmp(n.nim_history, "pointerMove {\"x\":2}\nbutton {\"label\":\"A\"}\nsetSceneState {}\n") == 0);
    CHECK(n.renders == 3 && !fos_events_deferred_pending() && !fos_events_deliver_deferred());

    /* Full: refused, logged, nothing kept. */
    reset();
    n.on_render_task = false;
    for (int i = 0; i < 16; i++) {
        CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "button", "{}") == FOS_EVENT_DONE);
    }
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "button", "{}") == FOS_EVENT_BUSY);
    CHECK(strstr(n.log, "event:dropped") != NULL);

    /* Rendered on the server since they were queued (docs/server-rendering.md
     * "Keys, touch and the schedule"): delivering them relays them, and the
     * queue takes events again. */
    CHECK(fos_events_deferred_pending());
    n.remote = true;
    n.on_render_task = true;
    CHECK(fos_events_deliver_deferred());
    CHECK(!fos_events_deferred_pending() && n.nim_sends == 0 && n.relays == 16);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "button", "{}") == FOS_EVENT_DONE);
    n.remote = false;

    /* The firmware's own part answers from any task, as before. */
    reset();
    n.on_render_task = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "render", NULL) == FOS_EVENT_DONE);
    CHECK(n.renders == 1 && !fos_events_deferred_pending());

    /* No runtime in this build. */
    reset();
    n.nim_available = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "button", "{}") == FOS_EVENT_FAILED);
    CHECK(n.nim_sends == 0);
}

static void test_rendered_on_the_server(void)
{
    /* A key edge goes to the relay, not the runtime, and only wakes the
     * render task: the press is sent once it is decided. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_DRIVER, "gpio", "{\"label\":\"A\",\"action\":\"down\",\"atMs\":5}") ==
          FOS_EVENT_DONE);
    CHECK(n.nim_sends == 0 && n.relays == 1 && n.wakes == 1 && n.renders == 0);
    CHECK(strcmp(n.relayed, "driver gpio {\"label\":\"A\",\"action\":\"down\",\"atMs\":5}\n") == 0);

    /* So do a finger, from any task (nothing is deferred: the relay is not
     * the runtime). */
    reset();
    n.remote = true;
    n.on_render_task = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_DRIVER, "pointerDown", "{\"x\":1}") == FOS_EVENT_DONE);
    CHECK(n.relays == 1 && n.wakes == 1 && !fos_events_deferred_pending());

    /* A schedule entry and the frame's HTTP API: relayed, and a pull now.
     * The switch is the plane's: no slot is selected here, with or without
     * a direction, and a runtime is not needed (a C3 has none). */
    reset();
    n.remote = true;
    n.nim_available = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "setCurrentScene", "{\"sceneId\":\"news\"}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "setCurrentScene", "{\"direction\":\"next\"}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "setSceneState", "{\"state\":{\"a\":1}}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "myEvent", NULL) == FOS_EVENT_DONE);
    CHECK(n.selects == 0 && n.nim_sends == 0 && n.relays == 4 && n.renders == 4 && n.wakes == 0);
    CHECK(strcmp(n.relayed,
                 "schedule setCurrentScene {\"sceneId\":\"news\"}\n"
                 "http:write setCurrentScene {\"direction\":\"next\"}\n"
                 "http:admin setSceneState {\"state\":{\"a\":1}}\n"
                 "schedule myEvent {}\n") == 0);

    /* A pointer pressed over HTTP (the workspace's tap, forwarded) is a
     * gesture like a finger's: its down and a move wait for the lift, which
     * asks for the pull, so the plane hears the press whole. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "pointerDown", "{\"x\":1,\"y\":2}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "pointerMove", "{\"x\":3,\"y\":2}") == FOS_EVENT_DONE);
    CHECK(n.relays == 2 && n.wakes == 2 && n.renders == 0 && n.http_presses == 2 && n.http_lifts == 0);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "pointerUp", "{\"x\":3,\"y\":2}") == FOS_EVENT_DONE);
    CHECK(n.relays == 3 && n.renders == 1 && n.http_lifts == 1);
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "pointerCancel", "{}") == FOS_EVENT_DONE);
    CHECK(n.http_lifts == 1 && n.renders == 1);
    /* The glass's own presses are the touch queue's to time. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_DRIVER, "pointerUp", "{}") == FOS_EVENT_DONE);
    CHECK(n.http_presses == 0 && n.http_lifts == 0 && n.wakes == 1 && n.renders == 0);

    /* The allow-list still decides first: a key may not say setSceneState. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_DRIVER, "setSceneState", "{}") == FOS_EVENT_REFUSED);
    CHECK(n.relays == 0);

    /* `render` and the device commands are the firmware's, as always. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "render", NULL) == FOS_EVENT_DONE);
    CHECK(n.fresh_renders == 1 && n.relays == 0);
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "reload", NULL) == FOS_EVENT_DONE);
    CHECK(n.syncs == 1 && n.relays == 0);
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "reboot", "{}") == FOS_EVENT_DONE);
    CHECK(n.restarts == 1 && n.relays == 0);

    /* What the plane said itself is the plane's already: a pull, nothing
     * relayed back. A cloud verb, and a backend command (http:admin, the
     * frame's HTTP API's origin too) through the plane's door. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_CLOUD, "setCurrentScene", "{\"sceneId\":\"x\"}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch_from_plane(FOS_ORIGIN_CLOUD, "button", "{}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch_from_plane(FOS_ORIGIN_HTTP_ADMIN, "setSceneState", "{}") == FOS_EVENT_DONE);
    CHECK(fos_events_dispatch_from_plane(FOS_ORIGIN_HTTP_ADMIN, "setCurrentScene", "{\"sceneId\":\"y\"}") ==
          FOS_EVENT_DONE);
    CHECK(n.relays == 0 && n.renders == 4 && n.selects == 0 && n.nim_sends == 0);
    /* Its allow-list too. */
    CHECK(fos_events_dispatch_from_plane(FOS_ORIGIN_CLOUD, "open", "{}") == FOS_EVENT_REFUSED);
    /* Rendered here, the plane's door is the ordinary one. */
    reset();
    CHECK(fos_events_dispatch_from_plane(FOS_ORIGIN_HTTP_ADMIN, "setCurrentScene", "{\"sceneId\":\"y\"}") ==
          FOS_EVENT_DONE);
    CHECK(n.selects == 1 && strcmp(n.selected, "y") == 0 && n.relays == 0);

    /* A plane's event queued for the render task while it rendered locally
     * and delivered after a switch to remote: still not relayed back. */
    reset();
    n.on_render_task = false;
    CHECK(fos_events_dispatch_from_plane(FOS_ORIGIN_HTTP_ADMIN, "button", "{}") == FOS_EVENT_DONE);
    CHECK(fos_events_deferred_pending());
    n.remote = true;
    n.on_render_task = true;
    fos_events_deliver_deferred();
    CHECK(n.relays == 0 && n.nim_sends == 0 && !fos_events_deferred_pending());

    /* The console speaks for the runtime here: not the plane's to take. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SYSTEM, "button", "{}") == FOS_EVENT_FAILED);
    CHECK(n.relays == 0 && strstr(n.log, "event:unsupported") && strstr(n.log, "not on this host"));

    /* A full relay or a payload it will not carry: the producer hears it. */
    reset();
    n.remote = true;
    n.relay_result = false;
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_WRITE, "setSceneState", "[1]") == FOS_EVENT_FAILED);
    CHECK(n.renders == 0);

    /* The backlight is the board's: switched here, and the scene still hears it. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch(FOS_ORIGIN_SCHEDULE, "turnOff", NULL) == FOS_EVENT_DONE);
    CHECK(n.display_power_calls == 1 && n.display_power == 0 && n.relays == 1);
    CHECK(fos_events_dispatch(FOS_ORIGIN_HTTP_ADMIN, "toggleScreen", NULL) == FOS_EVENT_DONE);
    CHECK(n.display_power_calls == 2 && n.display_power == -1);
    CHECK(fos_events_dispatch_from_plane(FOS_ORIGIN_CLOUD, "turnOn", NULL) == FOS_EVENT_DONE);
    CHECK(n.display_power_calls == 3 && n.display_power == 1 && n.relays == 2);
}

static void test_runtime_hook(void)
{
    /* What the Nim dispatcher hands back lands in the same code — and that
     * code never calls into the runtime, whose lock the caller holds. */
    n.hook = NULL;
    fos_events_init();
    CHECK(n.hook != NULL);
    if (n.hook == NULL) return;

    reset();
    CHECK(!n.hook("metrics", "{}"));
    CHECK(strstr(n.log, "event:unsupported") != NULL && strstr(n.log, "\"origin\":\"scene\"") != NULL);
    CHECK(n.nim_sends == 0 && n.nim_render_polls == 0);

    reset();
    CHECK(n.hook("reload", NULL));
    CHECK(n.syncs == 1 && n.renders == 1 && n.nim_sends == 0 && n.nim_render_polls == 0);

    /* Two keys pressed together, by the frame's map. */
    reset();
    CHECK(n.hook("toggleLight", "{}"));
    CHECK(n.light == 50 && n.renders == 0 && n.nim_sends == 0 && n.nim_render_polls == 0);

    /* A key the frame's map binds to the volume: the dispatcher checked who
     * said it, and a scene may not, so it is the map's. */
    reset();
    CHECK(n.hook("volumeDown", "{}"));
    CHECK(n.sound_commands == 1 && strcmp(n.sound, "eventMap volumeDown {}") == 0);
    CHECK(n.renders == 0 && n.nim_sends == 0 && n.nim_render_polls == 0);

    /* Under the runtime lock a restart is always the deferred one: no log
     * upload while the lock is held. */
    reset();
    CHECK(n.hook("reboot", "{}"));
    CHECK(n.tasks == 1 && n.flushes == 0 && n.restarts == 0);
}

static void test_input(void)
{
    /* A device's own input on the render task: the struct goes to the Nim
     * dispatcher as it is, no JSON written. */
    reset();
    fos_input_t touch = {.event = FOS_EVENT_ID_POINTER_DOWN, .flags = FOS_INPUT_POSITION | FOS_INPUT_STAMPED,
                         .pointer_type = 1, .action = -1, .pointer_id = 1, .buttons = 1, .x = 100, .y = 200,
                         .at_ms = 42};
    n.nim_render_requested = true;
    CHECK(fos_events_dispatch_input(FOS_ORIGIN_DRIVER, &touch) == FOS_EVENT_DONE);
    CHECK(n.nim_inputs == 1 && n.nim_sends == 0 && n.nim_origin == FOS_ORIGIN_DRIVER);
    CHECK(n.nim_input.event == FOS_EVENT_ID_POINTER_DOWN && n.nim_input.x == 100 && n.nim_input.at_ms == 42);
    CHECK(n.scene_renders == 1);

    /* The contract's allow-list, by the id: the cloud says no touch. */
    reset();
    CHECK(fos_events_dispatch_input(FOS_ORIGIN_CLOUD, &touch) == FOS_EVENT_REFUSED);
    CHECK(n.nim_inputs == 0 && strstr(n.log, "event:refused") != NULL);

    /* An id that is none of the contract's is nothing. */
    reset();
    fos_input_t nothing = {.event = 255};
    CHECK(fos_events_dispatch_input(FOS_ORIGIN_DRIVER, &nothing) == FOS_EVENT_FAILED);
    CHECK(n.nim_inputs == 0 && n.nim_sends == 0);

    /* From another task it is queued for the render task, as JSON, and
     * delivered by the JSON road. */
    reset();
    n.on_render_task = false;
    fos_input_t key = {.event = FOS_EVENT_ID_KEY_DOWN, .action = -1, .code = 30};
    CHECK(fos_events_dispatch_input(FOS_ORIGIN_DRIVER, &key) == FOS_EVENT_DONE);
    CHECK(n.nim_inputs == 0 && n.nim_sends == 0 && n.wakes == 1);
    n.on_render_task = true;
    CHECK(fos_events_deliver_deferred());
    CHECK(n.nim_sends == 1 && strcmp(n.nim_event, "keyDown") == 0 && strcmp(n.nim_payload, "{\"linuxCode\":30}") == 0);

    /* Rendered on the server: relayed as the producers always wrote it. */
    reset();
    n.remote = true;
    CHECK(fos_events_dispatch_input(FOS_ORIGIN_DRIVER, &touch) == FOS_EVENT_DONE);
    CHECK(n.nim_inputs == 0 && n.relays == 1);
    CHECK(strcmp(n.relayed, "driver pointerDown {\"x\":100,\"y\":200,\"pointerId\":1,\"pointerType\":\"touch\","
                            "\"button\":0,\"buttons\":1,\"atMs\":42}\n") == 0);
}

int main(void)
{
    test_input();
    test_allow_list();
    test_refused_name_is_escaped();
    test_render();
    test_set_current_scene();
    test_restart();
    test_other_commands();
    test_scene_events();
    test_rendered_on_the_server();
    test_runtime_hook();
    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
