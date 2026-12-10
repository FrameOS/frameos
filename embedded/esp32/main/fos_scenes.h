/*
 * Interpreted-scene storage and sync.
 *
 * Scenes are the backend's scenes.json array, stored on the `state` SPIFFS
 * partition (/state/scenes.json) so they survive reboots and deep sleep,
 * and hot-loaded into the Nim runtime (QuickJS) without reflashing.
 *
 * Threading: everything that touches the Nim runtime happens on the render
 * (fos_client) task. HTTP/console producers persist the payload and set a
 * pending flag; the render loop applies it before the next render.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "fos_scene_pieces.h"

struct cJSON;

/* Who installed the scenes a frame is holding. Not cosmetic: fos_cloud.c keys
 * the RFC1918 LAN deny (fos_netguard) on this, so provider-pushed scenes stay
 * fenced off the owner's LAN even after the frame is demoted from cloud
 * management. Persisted in /state/scene-index.json (top-level "source") and
 * mirrored in NVS so the answer survives reboots and the store→apply window. */
typedef enum {
    FOS_SCENES_SOURCE_LOCAL = 0,   /* HTTP POST /uploadScenes, USB console, portal */
    FOS_SCENES_SOURCE_BACKEND,     /* fos_scenes_sync() from the configured backend */
    FOS_SCENES_SOURCE_CLOUD,       /* cloud provider's set_scenes over the WS link */
} fos_scenes_source_t;

/* Mount /state and mark any cached scenes.json for loading. */
esp_err_t fos_scenes_init(void);

/* Pull scenes from the backend if they changed (sha256 ETag) and take them
 * (fos_scenes_take_backend_payload). Render task only. `force` refetches
 * unconditionally. */
esp_err_t fos_scenes_sync(bool force);

#define FOS_SCENES_ETAG_LEN 80
/* The backend's scenes when they changed since the etag held (or a sync was
 * asked for, or `force`): read in pieces, each scene in a block of its own
 * (fos_scene_pieces.h), for fos_scenes_take_backend_payload, its etag in
 * `etag_out`; NULL when unchanged or on an error (logged, in `out_err`). Any
 * task: the backend link task fetches with it, so the download is off the
 * render task (fos_client.c). */
fos_scene_set_t *fos_scenes_backend_fetch(bool force, char *etag_out, size_t etag_len, esp_err_t *out_err);
/* A payload fetched with fos_scenes_backend_fetch: into the runtime now when
 * there is room for it whole, and onto flash by the scene store's own task
 * (as changes or the combined file, then the etag and the source); without
 * the room, onto flash first and then applied one scene at a time. A patch
 * (`?patch=1`) is written here, scene by scene. Takes `set`. Render task
 * only. */
esp_err_t fos_scenes_take_backend_payload(fos_scene_set_t *set, const char *etag);
/* The store task still has a payload to write. A deep sleep and a restart wait
 * for it (fos_scenes_store_wait: false when `timeout_ms` ran out first). */
bool fos_scenes_store_busy(void);
bool fos_scenes_store_wait(uint32_t timeout_ms);
/* The boot's first render is done (or tried): the scene store's sweep, put
 * off at init so it does not hold the store lock in front of that picture,
 * goes to the store task now. Render task; once a boot, cheap after. */
void fos_scenes_first_render_done(void);
bool fos_scenes_state_mounted(void);

/* The most of a scene set held in memory at once: a producer's whole payload
 * (fos_scenes_set_json_from refuses more), what a usb_api `scenes-deflated
 * put` inflates to. A bigger set is read into the store as it comes
 * (fos_scenes_set_streamed). */
#define FOS_SCENES_HELD_MAX_BYTES (512 * 1024)

/* A whole local set too big to hold, `len` bytes of a JSON array that `read`
 * hands over in pieces (as fos_http_body_io_t's: how many, 0 at the end, < 0
 * on an error): each scene written to the store as it comes, the way a
 * backend's big answer is, and made the set in one change. The usb_api
 * `scenes-deflated set` past FOS_SCENES_HELD_MAX_BYTES, inflated as it is
 * read. It goes over a set that waits for its apply. fos_scenes_room_for_set
 * says first whether /state has room for it beside the set it holds, and
 * whether what waits is a combined payload the store cannot add to yet. */
esp_err_t fos_scenes_room_for_set(size_t len);
esp_err_t fos_scenes_set_streamed(int (*read)(void *ctx, char *buf, int len), void *ctx, size_t len);

/* Persist a scenes JSON payload (local push, e.g. POST /api/scenes) and mark
 * it pending. Safe from any task; trigger a render to apply.
 * fos_scenes_set_json() means FOS_SCENES_SOURCE_LOCAL; every non-local caller
 * must declare itself via fos_scenes_set_json_from(). */
esp_err_t fos_scenes_set_json(const char *json, size_t len);
esp_err_t fos_scenes_set_json_from(const char *json, size_t len,
                                   fos_scenes_source_t source);
/* The same, written as fast as flash goes instead of paced around renders
 * and taps: the set names a scene to show and somebody waits to see it. */
esp_err_t fos_scenes_set_json_urgent(const char *json, size_t len, fos_scenes_source_t source);

/* One scene at a time. Add or replace one scene (a JSON object with an `id`),
 * remove one, or apply a control plane's patch (`put`: the scenes that
 * changed, `order`: every id the frame should hold, in order; the rest go;
 * no `order`: the puts are added and every other scene stays).
 * Safe from any task: the bytes are on flash when this returns and the render
 * task picks the change up (fos_scenes_apply_pending), reloading the resident
 * scene only if it is what changed. A scene already on the frame is never
 * overwritten in place, so a failed write keeps the one it had.
 * `out_id` receives the scene's id. `etag` is what fos_scenes_etag() reports
 * afterwards (NULL: "local", as for a whole-set upload). `urgent`: the change
 * activates a scene and somebody waits to see it, so it is written as fast as
 * flash goes instead of paced around renders and taps. */
esp_err_t fos_scenes_put(const char *json, size_t len, fos_scenes_source_t source, bool urgent,
                         char *out_id, size_t out_id_len);
/* Every scene of a JSON array added or replaced as one change, the rest of the
 * frame's scenes kept: written as a set is (fos_scene_store_add_set), so the
 * index is written once, not once a scene. */
esp_err_t fos_scenes_put_many(const char *json, size_t len, fos_scenes_source_t source);
esp_err_t fos_scenes_delete(const char *scene_id, fos_scenes_source_t source);
esp_err_t fos_scenes_apply_patch(const struct cJSON *put, const struct cJSON *order,
                                 fos_scenes_source_t source, const char *etag, bool urgent);

/* A graph written as its app on the board (docs/graph-to-app.md "Written on
 * a frame"): this firmware runs no graph, so the runtime converts one the
 * first time it reads it off its slot (frameos/src/frameos/slot_graphs.nim)
 * and asks these. Render task only, from inside a scene's load.
 * fos_scenes_graph_answer: what to do with the graph of that key (the
 * runtime's, of its text): write its app over it; run the app from memory
 * and write nothing now (a change waits for its apply, the store task
 * writes, the running image is an update not confirmed yet); nothing, the
 * converter refused it before (fos_scenes_graph_refused, remembered across
 * a deep sleep); or run the app from memory because the store had no place
 * for it (remembered the same way).
 * fos_scenes_rewrite: `json` in the place of the scene `scene_id`, the same
 * scene: a new slot, the index switched, and the render task's own map with
 * it, so the runtime reads the scene's files from the new slot at once. The
 * set stays the one it was (its etag, its source, the cloud's checksum) and
 * nothing waits for an apply. False: nothing changed; what the store itself
 * refused (no room on /state, a scene too big for a file) is remembered
 * under `key` as FOS_GRAPH_NO_PLACE. */
#define FOS_GRAPH_WRITE 0
#define FOS_GRAPH_NOT_NOW 1
#define FOS_GRAPH_REFUSED 2
#define FOS_GRAPH_NO_PLACE 3
int fos_scenes_graph_answer(uint32_t key);
void fos_scenes_graph_refused(uint32_t key);
bool fos_scenes_rewrite(uint32_t key, const char *scene_id, const char *json, size_t len);

/* One stored scene's JSON; caller frees. NULL when there is no such scene. */
char *fos_scenes_get_json(const char *scene_id, size_t *out_len);

/* What /state holds, added to `report` (nothing when NULL):
 * stateTotalBytes / stateUsedBytes (the partition, `esp_spiffs_info`),
 * scenesBytes and sceneCount. The cloud's hardware.storage, the backend
 * hello's storage and the scene list's all come from here. */
void fos_scenes_add_storage_json(struct cJSON *report);
/* How many scenes the frame holds, off the storage report's cache (one read
 * of the index per change of the store): the cloud hello's `scene_count`. */
int fos_scenes_held_count(void);

/* The index alone, as a tree the caller cJSON_Delete()s (NULL without one):
 * no storage report, which stats every slot file. */
struct cJSON *fos_scenes_read_index(void);

/* The index ({"scenes":[{"id","name","refreshInterval","slot","bytes",...}],
 * "default","source"}) and "storage" as above. Caller cJSON_free()s. */
char *fos_scenes_list_json(void);

/* Source of the stored scenes. Safe to read from any task (plain volatile
 * int, same convention as the other fos_scenes flags; it changes only when a
 * new payload is stored or applied). Defaults to LOCAL on a pre-upgrade
 * store whose index has no "source" key. */
fos_scenes_source_t fos_scenes_source(void);
bool fos_scenes_from_cloud(void);

/* Last storage/sync error detail, suitable for HTTP/USB responses. */
const char *fos_scenes_last_error(void);

/* Copy the persisted scenes JSON array. Caller owns the returned buffer. */
char *fos_scenes_json_copy(size_t *out_len);

/* One scene of the payload by id, read off its slot on the lazy path, for
 * the Nim runtime when a resident split names a panel that is not resident
 * (frameos/src/embedded/embedded_runtime.nim). Caller frees; NULL when the
 * payload has no such scene. */
char *fos_scenes_read_scene_json(const char *scene_id, size_t *out_len);
/* The same bytes without the log lines: the runtime reading an app's files
 * again when an interpreter starts. */
char *fos_scenes_read_scene_file(const char *scene_id, size_t *out_len);

/* Ask the render task to force a backend sync on its next pass. */
void fos_scenes_request_sync(void);

/* Queue a scene switch. Safe from any task; the render task applies it before
 * the next render so Nim/QuickJS scene state stays single-threaded. */
esp_err_t fos_scenes_select(const char *scene_id);
/* Writes the scene marks a switch on the render task left owed (last_scene,
 * pending_scene) in one NVS commit: the state writer's, and before a deep
 * sleep or a restart. */
void fos_scenes_flush_marks(void);

/* Apply a queued scene switch. Render task only. True if selection changed. */
bool fos_scenes_apply_pending_selection(void);

/* Apply pending scenes (file → Nim). Render task only. True if applied. */
bool fos_scenes_apply_pending(void);

/* A one-scene change is waiting for the render task. The wait between renders
 * picks it up without a render, unless it is the scene showing. */
bool fos_scenes_patch_pending(void);
/* fos_scenes_take_switched() would say true; does not consume it. */
bool fos_scenes_switched_pending(void);

/* A payload or a selection is waiting for the render task. A deep-sleeping
 * frame checks this before it sleeps: work that landed during the render
 * gets a pass now instead of after the sleep (fos_client.c). */
bool fos_scenes_work_pending(void);
bool fos_scenes_selection_pending(void);

/* True once per switch: the render task changed the resident scene, or
 * applied a payload pushed since boot, since the last call. The pass that
 * sees it renders even when it woke only to check in — the panel shows the
 * previous scene. Render task only. */
bool fos_scenes_take_switched(void);
/* The scene settings (system/sceneSettings) are on the panel: what they show
 * of the frame (fos_frame_settings.c) changed, so render them again. */
bool fos_scenes_settings_shown(void);
/* `scene_id` is the scene on the panel (no built-in scene over it): the
 * scene store's host (fos_store.c) draws it again when it has news. */
bool fos_scenes_showing(const char *scene_id);

/* Monotonic count of apply attempts made by the render task, and whether the
 * most recent one loaded into the runtime. A producer records the generation
 * before calling fos_scenes_set_json() and polls until it changes, which is
 * how the cloud client learns that a pushed payload actually went live before
 * it reports `scene_ack`. Safe to read from any task. */
uint32_t fos_scenes_apply_generation(void);
bool fos_scenes_apply_succeeded(void);

/* Moves with every change of the stored scenes (a push applied, a scene
 * patched, a sweep): the storage report (fos_scenes_add_storage_json) is
 * stale once it does, and the cloud client sends a fresh one. Any task. */
uint32_t fos_scenes_store_generation(void);

/* Number of scenes currently loaded into the Nim runtime. */
int fos_scenes_loaded(void);

/* ETag of the last synced payload ("" when none). */
const char *fos_scenes_etag(void);

/* True when /state holds a scene payload (the combined scenes.json or the
 * per-scene index an earlier boot split it into). False on a fresh or
 * wiped state partition — a SPIFFS autoformat after corruption, a flash
 * relayout — even when NVS still remembers what used to be there. */
bool fos_scenes_stored(void);

/* Called right before an out-of-memory restart (frameos_nim_glue.c): remember
 * the scene that was resident, so the boot-time restore does not put the same
 * scene straight back on the panel — a scene that aborts on every render
 * would otherwise loop the board (abort, leak, abort, restart, restore,
 * …) faster than the cloud can switch it away. */
void fos_scenes_mark_oom_restart(void);

/* Remove every file on the /state partition: the scene payload and its
 * split slots, the schedule, the cached cloud payloads, the OTA spill.
 * `factory-reset` calls this before erasing NVS, so a handed-on board does
 * not bring the previous owner's scenes — and the secrets typed into their
 * node fields — back on the next enrollment. The SD card is left alone (it
 * is the owner's photos; format it with `sd format`). */
void fos_scenes_wipe_state(void);
