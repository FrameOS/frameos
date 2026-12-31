# FrameOS API Triality

FrameOS has three API faces that need to feel like one product:

- Backend control plane: multi-frame, multi-project FastAPI service, project-scoped under `/api/projects/:project_id`.
- FrameOS Pi local admin: the Nim runtime running on a frame, serving a single-frame `/admin` UI and `/api` routes directly from the device.
- FrameOS ESP32 local/admin: the embedded HTTP server, with a smaller local API plus backend-facing embedded sync routes.

The long-term contract is not three independent APIs. It is one canonical frame-management API with adapters at the edges. Feature code in the frontend should call logical `/api/...` paths. The backend adapter project-scopes them. The Pi adapter serves them directly. The ESP32 adapter implements the subset it can support locally and uses backend embedded routes for remote render, scene, settings, and OTA work.

## Core Principles

- The canonical management contract is the frontend/backend shape: snake_case JSON, `/api/frames`, `/api/apps`, `/api/fonts`, and `/api/frames/:id/...`.
- Backend paths are project-scoped on the wire: `/api/projects/:project_id/frames/:id`. Frontend code should still call `/api/frames/:id`; `apiFetch` owns backend scoping.
- Local frame paths are unscoped on the wire: `/api/frames/:id`. In frame-control mode `apiFetch` must not probe or prepend a project.
- Runtime config can stay native. Pi stores runtime config in camelCase `frame.json`, scenes in `scenes.json(.gz)`, and exposes/saves the canonical API shape through translation helpers.
- A local frame is a single-frame API. `GET /api/frames` still returns a list, but only with the local frame.
- Legacy Pi/ESP32 routes such as `/uploadScenes`, `/reload`, `/state`, and `/image` are aliases for compatibility. New UI code should prefer `/api/frames/:id/...`.
- Backend-only operations, such as deploy, buildroot image creation and SSH key installation, remain backend-only until a concrete standalone implementation exists.

## Abstractions

- `frontend/src/utils/apiFetch.ts`: API transport boundary. Backend mode resolves `/api/...` through `projectApiPath`. Frame-control mode talks directly to the local frame without project discovery.
- `frameos/src/frameos/server/api.nim`: Pi frame API adapter. `frameApiPayload` exposes a backend-shaped frame object. `persistFrameApiUpdate` maps frontend/backend snake_case updates into runtime `frame.json` and saves scenes to the active scenes file.
- `frameos/src/frameos/server/routes/frame_api_routes.nim`: Pi canonical local routes. This is the local target for the shared frontend.
- `backend/app/utils/frame_http.py`: backend-to-frame HTTP adapter. It normalizes auth, host, embedded last-boot IP, proxying, and response handling when the backend talks to frames.
- `embedded/esp32/main/fos_http.c`: ESP32 local route adapter. It implements the local subset, maps `/api/frames/:id/...` aliases to embedded handlers, and keeps old simple routes alive.
- `backend/app/api/embedded_device.py`: backend API consumed by ESP32 devices for render, scenes, settings, and OTA.

## Compatibility Table

Status legend:

- Full: implemented and intended as part of the shared contract.
- Partial: implemented with reduced data or behavior.
- Alias: compatibility route; do not build new frontend dependencies on it.
- Backend only: intentionally only on the control plane.
- Planned: target behavior is defined but not implemented yet.
- N/A: not meaningful for that interface.

| Capability | Canonical route | Backend control plane | FrameOS Pi local | FrameOS ESP32 local | Target behavior |
| --- | --- | --- | --- | --- | --- |
| Apps catalog | `GET /api/apps` | Full, project-scoped | Full, bundled repo app catalog | Partial, returns empty list today | Same response shape everywhere; ESP32 may return a filtered catalog. |
| App source helpers | `GET /api/apps/source`, `POST /api/apps/validate_source` | Full | N/A | N/A | Backend-only authoring helpers unless local code editing is added. |
| Fonts list | `GET /api/fonts` | Full, project-scoped | Full, reads local assets fonts | Full, built-in face + `fonts/` on the SD card, plus `mounted` | The empty `file` is the built-in face everywhere. `mounted: false` means "no card", which is why the list is short — not "no fonts". FrameOS Cloud serves the bundled catalogue (no project uploads to add), so the font picker works there too. |
| Font file | `GET /api/fonts/:font` | Full | Full, local TTF from assets | Full, streamed off the SD card | Same path; content type may vary by font. On the cloud it redirects to the static copy. |
| Templates list | `GET /api/templates` | Full | N/A in frame-control mode | N/A | Template gallery remains backend/project data. Local UI should not require it to edit an existing standalone frame. |
| Templates CRUD/export | `/api/templates...` | Full | N/A | N/A | Backend-only until a local template store exists. |
| Frame list | `GET /api/frames` | Full, multi-frame | Full, single-frame list | Full, single-frame list | Always returns `{ frames: [...] }`. |
| Frame detail | `GET /api/frames/:id` | Full, DB-backed | Full, translated from runtime config and scene file | Partial, embedded summary | Always returns `{ frame: ... }`; fields can be absent if unsupported. |
| Frame save | `POST /api/frames/:id` | Full, DB-backed | Full for standalone config/scenes, translated into `frame.json` and `scenes.json(.gz)`; the save APPLIES (see "On-device save side effects" below) | Partial, NVS-backed embedded fields and scenes | The shared editor can save to backend, Pi, or ESP32 directly. ESP32 intentionally ignores unsupported backend-only fields. FrameOS Cloud accepts only `{name}` on this route (rename; a name-only settings push under the hood) and refuses other keys — full saves ride its declarative `/settings` allowlist. |
| Frame create | `POST /api/frames/new` | Full | N/A | N/A | Backend-only for now. Local setup creates the single frame implicitly. |
| Frame import/adoption | `POST /api/frames/import`, `POST /api/frames/adopt` | Full import; adoption reads the local canonical API and writes server credentials back | Source payload = admin-authenticated `GET /api/frames/1` (secrets included); with the adoption code, `POST /api/adopt {code}` hands over the admin login first | Adoption by code only: `GET /api/adopt` says what it is, `POST /api/adopt {code, backend, apiKey, frameId, sendLogs}` writes the backend into NVS and restarts | Adoption: backend logs into the frame's admin API, imports config + scenes, pushes `server_*` back through `POST /api/frames/1`. By code (the frame page's Link to backend), a Pi hands over its admin login and the same flow runs; an ESP32 gets a new embedded row and is told the backend. |
| Frame delete/archive | `DELETE /api/frames/:id`, archive via `POST /api/frames/:id` | Full | N/A | N/A | Backend-only; local frame cannot delete itself from a project. |
| Ping | `GET /api/frames/:id/ping` | Full, probes frame/agent/backend state | Full, local pong | Full, local pong | Same shape with `ok`, `mode`, `target`, `status`, `message`. |
| Current public state | `GET /api/frames/:id/state` | Full, proxied/cached from frame | Full | Full | Same `{ sceneId, state }` shape. |
| All public states | `GET /api/frames/:id/states` | Full, proxied/cached from frame | Full | Full | Same `{ sceneId, states }` shape. |
| Uploaded scenes readback | `GET /api/frames/:id/uploaded_scenes` | Full, proxied/cached | Full | Full | Same `{ scenes: [...] }` shape. |
| One scene at a time | `GET /api/frames/:id/scenes`, `GET /api/frames/:id/scenes/:sceneId`, `POST /api/frames/:id/scenes`, `POST /api/frames/:id/scenes/delete?id=` | N/A | N/A | Full (`embedded/esp32/README.md` "One scene at a time"): list with sizes and storage, read one, add or replace one, remove one | ESP32 only: its store is one file per scene. A Pi keeps one `scenes.json.gz`. |
| Hot scene upload | `POST /api/frames/:id/upload_scenes` | Full, forwards to frame `/uploadScenes` | Full, sends local `uploadScenes` event | Full alias, stores uploaded scene payload | Canonical route is snake_case; camelCase `/uploadScenes` remains legacy. |
| Generic frame event | `POST /api/frames/:id/event/:event` | Full, forwards to frame | Full | Full | Canonical command path. Payload is event-specific JSON. |
| Generic body event | `POST /api/frames/:id/event` | N/A | Full local admin helper | N/A | Keep as Pi admin helper only; new shared UI should use `/event/:event`. |
| Render now | `POST /api/frames/:id/event/render` | Full | Full | Full | Triggers a render on the target interface. |
| Reload runtime | `POST /api/frames/:id/event/reload` or local reload alias | Full through event route | Full through event route and local save side effect | Full through event route and `/api/frames/:id/reload` | Prefer event route. A Pi save reloads the runtime when the config changed (restarts it for driver-init keys); `skip_runtime_reload: true` suppresses only that event. |
| Set current scene | `POST /api/frames/:id/event/setCurrentScene` | Full | Full | Full | Payload should include `sceneId` or `scene_id` where supported. |
| Set scene state | `POST /api/frames/:id/event/setSceneState` | Full | Full | Partial via Nim bridge when available | Keep event name stable; payload stays scene-defined. |
| Latest image | `GET /api/frames/:id/image` | Full, proxy/cache or backend image | Full, PNG; `HEAD` answers the same headers with no body; the encode is cached per driver render | Full, BMP preview today | UI should tolerate image content type. PNG is preferred where available. The SPA reads the sync hints off a HEAD after every image load. |
| Scene image | `GET /api/frames/:id/scene_images/:sceneId` | Full | Full, the runner's snapshot from memory on an Android frame, else the file; `?thumb=1` is a thumbnail; `system/index` (the status screen) is drawn on request when the snapshot is older than 10 min | Full, BMP preview alias | Same path. Backend may serve per-scene cached assets. |
| Scene image copy | `POST /api/frames/:id/scene_images/:sceneId/copy` | Full (`url`, `template_id`, `source_scene_id`) | Full for `url` (absolute http(s), or an embedded system template's `/api/repositories/system/…/image` path) and `source_scene_id`; `template_id` is 404 — saved templates live on the backend | N/A | Gives a freshly installed scene its cover before the first render. Same request shape on both. |
| Logs | `GET /api/frames/:id/logs` | Full, DB logs | Full, in-memory UI logs | Full, on-device ring (last 128 lines) | Same `{ logs: [...] }` shape. |
| Full logs | `GET /api/frames/:id/logs/full` | Full | N/A | N/A | Backend-only for historical logs. |
| Metrics | `GET /api/frames/:id/metrics` | Full, DB metrics | Full, local UI metrics | Full, ring of last 32 samples (one per render pass) | Same `{ metrics: [...] }` shape. |
| Recent metrics | `GET /api/frames/:id/metrics/recent` | Full | Full, the in-memory ring | N/A | Same `{ metrics: [...] }` shape; the backend's is the historical query. |
| Asset list | `GET /api/frames/:id/assets` | Full, frame/proxy aware (embedded frames proxy to the device) | Full, local assets | Full, SD walk (`{assets, truncated?, mounted}`) | Same `{ assets: [...] }` shape. |
| Asset file | `GET /api/frames/:id/asset?path=...` | Full (embedded frames proxy to the device) | Full | Full, streamed off the SD card | Same route for local files. Must preserve path safety. |
| Asset sync | `POST /api/frames/:id/assets/sync` | Full; on an ESP32 it uploads the project's fonts onto the SD card (400 with no card, 400 for virtual frames) | N/A | N/A | Also on FrameOS Cloud, which pushes the bundled catalogue one `asset_put` at a time and answers NDJSON progress rather than one response minutes later. The ESP32 renderer loads a named face from `{assets}/fonts`, one at a time. |
| Asset upload image | `POST /api/frames/:id/assets/upload_image` | Full (embedded frames proxy to the device) | Via `POST /api/frames/:id/assets/upload` (canonical since 2026-08-18) | Via `POST /api/frames/:id/assets/upload` | Same upload route on both device planes. |
| Asset upload file | `POST /api/frames/:id/assets/upload` | Full (embedded frames proxy to the device) | Full, canonical alias of the admin route (`admin_api_assets_routes.nim`, 2026-08-18) | Full, raw body + `?path=` query, streamed to SD | Same route everywhere; the Pi also keeps `/api/admin/frames/:id/assets/upload`. |
| Asset mkdir/delete/rename | `POST /api/frames/:id/assets/{mkdir,delete,rename}` | Full (embedded frames proxy to the device) | Full, canonical aliases of the admin routes (2026-08-18) | Full, form-encoded | Same routes everywhere. FrameOS Cloud has them too, over its `asset_*` verbs. |
| Photos library | `/api/photos/...` (`docs/photos.md`) | Full, project-scoped; files on disk | N/A | N/A | Control-plane only; FrameOS Cloud serves the same routes from R2. Frames read an album through its share link (`/api/photos/shared/{token}/...`, public router), never through their own credentials. |
| Deploy progress | `deploy_progress` on `GET /api/frames/:id` and every `update_frame` | Full: started by the deploy, fast deploy, restart, reboot, OTA and device-upgrade routes; moved by the worker's steps, the device's `bootup` / `reload` / `render:done` / `ota:*` / `cloud:upgrade` lines and the command queue's acks | N/A (the device's own lines feed the control plane) | N/A | One record per frame in the vocabulary of `docs/deploy-progress-contract.json`; FrameOS Cloud keeps the same column, started by `enqueueFrameCommand` and moved by the hub. `docs/deploy-progress.md` is the per-frame-type spec. |
| Pending actions | `GET /api/frames/:id/commands`, `DELETE /api/frames/:id/commands/:command_id` | Full, from its own per-frame command queue (`frame_command`, `app/utils/frame_commands.py`): what an ESP32 takes on its next pull (`embedded/esp32/README.md`, "Commands and state across deep sleep") | N/A | N/A | Same `{ commands: [...] }` shape and the same rules (TTL, supersede, at-most-once, cancel) as the cloud's `frame_commands`, so the workspace's "Waiting for the frame" panel is one component. A frame the backend pushes to directly (Linux) has nothing durable to observe and answers an empty list, never an error. |
| Firmware update progress | `firmware_update` and `pending_command_types` on `GET /api/frames`, `GET /api/frames/:id` and the `update_frame` broadcast | Full: `app/models/log.py` folds the device's `ota:<plane>` (ESP32) / `cloud:upgrade` (Pi) log lines into `frame.firmware_update` (`app/utils/firmware_update.py`, one vocabulary: waiting, downloading, progress, verified, error, up-to-date), folded into `done` by the boot that follows; `pending_command_types` is the live queue's distinct verbs | N/A (the device's own page reads its upgrade status file) | N/A | Same two fields as the cloud's frame row (`frame-hub/src/protocol.ts firmwareUpdateFromLogEntries`), so the shared workspace's status word, change-status tile, deploy drawer and "..." menu say "updating firmware 42%" / "update queued" on both planes from one decorator (`frameFirmwareUpdateProgress`). |
| Clear build cache | `POST /api/frames/:id/clear_build_cache` | Backend only | N/A | N/A | Build cache is backend-owned. |
| Reset frame | `POST /api/frames/:id/reset` | Backend only | N/A | N/A | Backend operation; local reset should become an explicit local command if needed. |
| Restart/reboot/stop | `POST /api/frames/:id/{restart,reboot,stop}` | Full for restart/reboot/stop | `POST /api/frames/:id/restart` is a real route (restarts the runtime); reboot/stop N/A | Partial via events/reload where meaningful | Avoid exposing unsupported power controls in local mode. FrameOS Cloud serves `/restart` and `/reboot` as aliases onto its durable queue (`restart_runtime` / `reboot`, 5-minute TTL); `stop` stays backend-only. |
| Deploy | `POST /api/frames/:id/deploy` | Backend only | N/A | N/A | Backend-only orchestration. |
| Fast deploy | `POST /api/frames/:id/fast_deploy` | Backend only | N/A | N/A | Backend-only orchestration. |
| Deploy plan | `GET/POST /api/frames/:id/deploy_plan` | Backend only | N/A | N/A | Backend-only planning. |
| Remote deploy/restart | `POST /api/frames/:id/{deploy_remote,restart_remote}` | Backend only | N/A | N/A | Backend-only SSH/agent operations. |
| Cancel deploy | `POST /api/frames/:id/cancel_deploy` | Backend only | N/A | N/A | Backend-only worker operation. |
| Build zip downloads | `POST /api/frames/:id/download_*_zip` | Backend only | N/A | N/A | Backend-only generated artifacts. |
| Buildroot SD image | `GET/POST /api/frames/:id/buildroot/sd_image`, download route | Backend only | N/A | N/A | Backend-only image generation. |
| TLS generation | `POST /api/frames/:id/tls/generate` | Backend only | N/A | N/A | Backend-owned certificate management. |
| SSH keys | `POST /api/frames/:id/ssh_keys` | Backend only | N/A | N/A | Backend-only SSH operation. |
| Embedded provisioning plan / OTA request | `GET /api/frames/:id/embedded/provisioning`, `POST /api/frames/:id/embedded/firmware/ota` | Backend only | Cloud flasher provisions from its own plan; `notify_update_available` | N/A as local API | Neither plane builds firmware: both flash and offer the signed release image. |
| Embedded USB deploy complete | `POST /api/frames/:id/embedded/usb_deploy_complete` | Backend only | N/A | N/A | Backend bookkeeping after USB flashing. |
| Embedded render fetch | `GET /api/frames/:id/embedded/render` | Device-facing backend route | N/A | Full consumer | ESP32 pulls packed bitmap from backend. Requires bearer auth. |
| Embedded scene fetch | `GET /api/frames/:id/embedded/scenes` | Device-facing backend route | N/A | Full consumer | ESP32 pulls canonical deployed scenes JSON. Requires bearer auth. |
| Embedded settings fetch | `GET /api/frames/:id/embedded/settings` | Device-facing backend route | N/A | Full consumer | ESP32 pulls device settings. Requires bearer auth. |
| Embedded image push | `POST /api/frames/:id/embedded/image?scene_id=` | Device-facing backend route | Hub `render` announce + `image_get` | Full producer | After a render the ESP32 posts the BMP its panel shows, so the backend has the image of a frame it cannot pull from (deep sleep, no mDNS, NAT); once a frame pushes, `GET /api/frames/:id/image` serves the push. Requires bearer auth. |
| Embedded OTA manifest/download | `GET/HEAD /api/frames/:id/embedded/ota/...?platform=` | Device-facing backend route | `GET /api/frames/:id/firmware/{manifest,download}` | Full consumer | Same manifest shape on both planes (`platform, version, size, minisig, downloadUrl`): the release relayed, verified on the device. Requires bearer auth. |
| Local setup | `POST /api/setup` | N/A | N/A | Full | ESP32 captive portal setup route. Target: eventually mirror enough canonical save behavior for local UI. |
| Pi setup hotspot | `POST /setup`, `GET /setup/status`, `GET /wifi` | N/A | Full while the hotspot is up (`web_routes.nim`; `/setup/status` answers off-hotspot too, without error detail) | N/A (the ESP32 has `/api/setup` above) | The Pi's first-boot captive portal (`docs/security-todo.md` lists what the unauthenticated form accepts). |
| Pi settings, repositories, cloud link, upgrade, LAN access | `/api/settings`, `/api/repositories*`, `/api/cloud/*`, `/api/upgrade*`, `/api/network/local-access*` | Backend has its own `/api/settings` and `/api/repositories` (project-scoped) | Full, admin-session routes | N/A | Pi-local admin surface; not shared UI. |
| Local network access (cloud frames) | `POST /api/frames/:id/lan_access/challenge`, `POST /api/frames/:id/lan_access` | N/A: backend-managed frames have no private-network deny | The `lan_access_challenge` / `lan_access_set` verbs; `/api/network/local-access*` on the admin page | The same verbs; `set allow_local_network` on the USB console | FrameOS Cloud only (`docs/lan-access.md`). Off needs no code; on needs the code the frame draws on its panel. |
| ESP32 actions and status | `/api/action/*` (eight routes), `/status` | N/A | N/A | Full | Portal/console helpers; not shared UI. |
| Backend device and sync verbs | `device/upgrade`, `sync`, `set_next_scene`, `scenes/{id}/convert`, the scene-image writers | Backend only | N/A | N/A | Backend orchestration and the Nim→JS converter (`docs/nim-to-js-scene-converter`). |
| Local scene metadata | `GET /api/scenes`, `GET /api/scene-state` | N/A | Alias/legacy equivalents exist through canonical state routes | Full simple routes | Keep for simple portals and diagnostics. Shared UI should use canonical state routes. |
| Legacy upload | `POST /uploadScenes` | N/A | Alias | Alias | Keep as frame runtime compatibility target; backend forwards hot uploads here internally. |
| Legacy reload | `POST /reload` | N/A | Alias | Alias | Keep as compatibility route. Prefer `/api/frames/:id/event/reload`. |
| Legacy state/image | `GET /state`, `/states`, `/image` | N/A | Alias | Alias | Keep for lightweight viewers and old clients. Prefer canonical frame routes. |
| Web admin shell | `/admin`, `/login`, `/ws/admin` | N/A | Full | Planned/separate portal | Pi serves the shared admin shell. ESP32 currently has a simpler portal/UI. |

## The fourth plane: FrameOS Cloud

The table above has three columns because it predates cloud-managed frames;
FrameOS Cloud is the fourth control plane and the shared SPA runs against it
too (`cloud-frontend/`). Its shape is different enough that a column would
mislead: there is no shell, no compiled build and no proxying to the device —
every frame-facing action is one of the verbs in
`docs/cloud-frames-contract.json` (`set_scenes`, `set_settings`,
`set_current_scene`, `asset_*`, `render`, `reboot`, `restart_runtime`,
`notify_update_available`, …) queued over the management WebSocket, plus the
declarative settings allowlist behind `POST /api/frames/{id}/settings`.

Verified absent on the cloud (2026-09-09): `/api/frames/:id/state`, `/states`,
`/uploaded_scenes`, `/upload_scenes`, `/ping`, `/assets/upload_image`,
`/api/apps`, `/api/templates`, `/api/assets`, `/api/cloud/status`. The SPA
answers the catalog ones with an empty body itself — `cloudEmptyCatalogs` in
`frontend/src/utils/apiFetch.ts` is the live record of that list, and
`workspaceSurfaces.ts` is the allow-list of panels and actions per plane; a
route or panel added to the shared SPA must be entered in one of the two or
it is cloud-visible and errors. What the cloud *does* serve of the table:
frame list/detail, rename (`POST /api/frames/:id` with `{name}` only),
scene list/assign, image and scene images, logs and metrics, assets
(list/get + the write verbs), `restart`/`reboot`, `commands`, the OTA
manifest. Everything else is `N/A`.

This file is hand-maintained; when a route family moves, regenerate the Pi
and ESP32 columns from the route registrations (`server/routes/*.nim`,
`fos_http.c`) rather than editing cells one at a time — the four-plane drift
found in the 2026-09 review was all in hand-edited cells.

## Clients: the SPA and the phone apps

The shared SPA is not the only client of this table. The iOS and Android apps
(`ios/`, `android/`, `docs/mobile-apps.md`) call the same canonical routes on
the backend and on FrameOS Cloud through an `apiFetch` of their own
(`APIClient` / `ApiClient`: the same project scoping, pinned to
`isProjectScopedApiPath` by `docs/api-path-fixtures.json`). A route that
moves, or a cell that changes from Full to N/A, is a change for every client:
`docs/mobile-apps.md` "Every action and its route" is the apps' column of this
table.

## Canonical Payloads

Frame list/detail:

```json
{
  "frame": {
    "id": 1,
    "name": "Kitchen",
    "mode": "rpios",
    "frame_host": "frame.local",
    "frame_port": 8787,
    "frame_access_key": "",
    "frame_admin_auth": { "enabled": true },
    "server_host": "backend.local",
    "server_port": 8989,
    "server_send_logs": true,
    "width": 800,
    "height": 480,
    "device": "inky.auto",
    "scenes": []
  }
}
```

Frame save:

```json
{
  "name": "Kitchen",
  "frame_admin_auth": { "enabled": true, "user": "admin", "pass": "secret" },
  "https_proxy": { "enable": false },
  "error_behavior": { "mode": "show_error_retry", "retry_seconds": 300 },
  "scenes": [],
  "next_action": "render"
}
```

Pi maps this into runtime config:

- `frame_admin_auth` -> `frameAdminAuth`
- `https_proxy.certs.server` -> `httpsProxy.serverCert`
- `https_proxy.certs.server_key` -> `httpsProxy.serverKey`
- `error_behavior.retry_seconds` -> `errorBehavior.retrySeconds`
- `timezone_updater` -> `timeZoneUpdates`
- `device_config` -> `deviceConfig`, PATCHED (present sub-keys win, `null`
  deletes, absent ones keep what the device had) — a form that knows only
  the partial-refresh keys, or a cloud push carrying only them, cannot drop
  the panel's pin overrides or render mode
- `scenes` -> active `scenes.json` or `scenes.json.gz`
- Original API fields -> `frameApi` in `frame.json` for sync/adoption fidelity

The other direction (GET `/api/frames/{id}`) reads the live config back through
the same key table (`frameApiKeyMap` in `frameos/src/frameos/server/api.nim`),
with `device_config` and `palette` served verbatim from `frame.json` — the SPA
writes more into both (ESP32 power keys, SD-card wiring, colour names) than
the runtime types, and its next save would otherwise lose it. Unprivileged
readers get secrets blanked: access/API keys, TLS material, admin credentials,
mount passwords, the hotspot password and the agent secret.

On the ESP32 four of those are **write-only for every reader**, admin
session included: `frame_admin_auth.pass`, `https_proxy.certs.server_key`,
`server_api_key` and `network.wifiPassword` are accepted on `POST` and come
back as `""` on `GET` (the backend↔frame hop is plain HTTP by default). The
device treats `""` on a write as "keep what is stored", and the backend
fills a blank secret from its own row before comparing or importing
(`_restore_write_only_secrets` in `frame_sync.py`), so a round-tripped
payload never clears anything.

`frame.json` itself is parsed straight into the typed config with jsony
(`frameos/src/frameos/config.nim`): field names are the JSON keys, defaults
live in `newHook`s, and scalars are read leniently (a quoted number, a
float for an int, `"true"` for a bool all parse; anything unreadable leaves
the default rather than refusing to boot the frame).

Scene/state:

```json
{ "sceneId": "weather", "state": {} }
```

```json
{ "sceneId": "weather", "states": { "weather": {} } }
```

Hot upload:

```json
{
  "sceneId": "weather",
  "scenes": [
    { "id": "weather", "name": "Weather", "data": {} }
  ]
}
```

## Frontend Rules

- Feature code calls `apiFetch("/api/...")`.
- Backend mode lets `apiFetch` resolve `/api/...` to `/api/projects/:project_id/...`.
- Frame-control mode skips project discovery and sends `/api/...` directly to the frame origin.
- Shared editor saves use `POST /api/frames/:id`; local Pi persistence is handled by the Pi adapter.
- Shared preview/state/assets reads use canonical `/api/frames/:id/...` routes.
- Template and backend-only build/deploy UI should be hidden or disabled in frame-control mode.
- The frontend should treat unsupported fields as absent, not fatal.

## Current Gaps

- ESP32 `POST /api/frames/:id` persists embedded-owned fields and scenes, but it does not yet support every backend/Pi field such as full asset management, timezone updater config, or backend deploy settings.
- ESP32 image routes currently return BMP previews. Shared UI should continue to use browser image loading and avoid assuming PNG.
- **On-device save side effects.** The Pi's `POST /api/frames/1` does what a backend deploy plus `frameos setup` would do for the fields it gets, in this order (`frameos/src/frameos/server/routes/frame_api_routes.nim`): (1) the change is classified by comparing frame.json before and after the merge (`classifyFrameConfigChange`, `api.nim`); (2) when `frame_port`, `bindHost` or anything under `https_proxy` changed, the new listeners are bound FIRST (`server/listener_control.nim`) — a port the runtime cannot bind or a certificate it cannot load answers `409 {detail}` and nothing is written, so frame.json never names a socket the frame is not serving on; (3) frame.json is written; (4) the runtime gets `restart` when a driver-init key changed (`device`, `device_config`, `gpio_buttons`, `palette`, `width`, `height`, `network`), otherwise `reload` when anything changed at all (an idempotent save sends nothing); (5) the system steps are queued on the settings worker thread (`server/settings_apply.nim`): `timezone` → `/etc/localtime` (rpios, buildroot), `mounts` → `/etc/fstab` + `mount -a` (rpios only; the Buildroot images have no cifs-utils and `frameos setup` skips it there too), `driver_setup` → `frameos driver-setup --reboot-if-required` (door or sudo) followed by the restart. Outcomes are `settings:*` log events. The response carries `apply: {runtime: "none"|"reload"|"restart", listeners: [{address, port, tls}], listeners_changed, system: [...]}`; the SPA's on-device Save (`frontend/src/scenes/frame/frameAdminApply.ts`) follows `listeners` to the frame's new origin when the page's own scheme and port are no longer served. Never applied on the device, and hidden from its settings page: the `reboot` cron line (a backend full-deploy write), Buildroot Wi-Fi credentials (SD-card provisioning), `upload_fonts` (a backend asset sync).
- Standalone adoption is explicit: `POST /api/frames/adopt` (backend) logs into the frame's local admin API, reads `GET /api/frames/1`, imports scenes/config, then writes backend server credentials back through `POST /api/frames/1` (`adopt_standalone_frame`, `backend/app/api/frame_sync.py`). It takes the frame's admin login, or the six-digit adoption code the frame page shows (Settings → the gear → Managed by → Link to backend; the local network access ceremony's code under the scope `adopt`). With a code the backend asks the frame `GET /api/adopt` (the typed port, else 8787 and then 80 for an ESP32) and spends the code on `POST /api/adopt`, once, never retried: a Pi answers its admin login (minting one if it has none) and the password flow continues with it, stored on the row as if typed; an ESP32 has no admin login, so the backend creates the embedded row first (platform, hardware preset, the device from its `panel`, a fresh server API key, the size only when the board said it) and sends `{code, backend, apiKey, frameId, sendLogs}`, deleting the row again if the board refuses. The frame's refusal tokens (`code_required`, `invalid_code`, `too_many_attempts`, `code_expired`, `rate_limited`, `managed`) come back as readable 400s. An adopted ESP32 keeps its board settings and its scenes: the backend reads them over the board's HTTP API once it is back on its new key, and sends it no scenes until it has (`backend/app/utils/embedded_scene_import.py`). Either kind's scenes come with the service keys they use: the frame is granted the groups its store scenes declare, as a store install grants them (`grant_store_scene_setting_groups`). Logs start flowing after the frame's next restart or deploy — the device log shipper binds its target at process start.
- **Admin-API-only frames ("remote lite").** An adopted generic Buildroot card ships no FrameOS Remote and the backend holds no SSH key or password for it (`frame_has_shell_access()` false, `backend/app/models/frame.py`; the SPA mirror is `isAdminApiOnlyFrame`, `frontend/src/scenes/workspace/workspaceSurfaces.ts`). An Android frame is always one, by its display device (`docs/android-frame.md` "On a control plane"). The backend never escalates such a frame to a shell: it is the frontend for the card's admin API, the way the cloud manages a frame. What rides the cached admin session (`_frame_admin_request`): the deploy (`push_backend_state_to_device` — service keys through `POST /api/settings` first, then the sync keys with explicit "off" forms for a cleared schedule / GPIO list / reboot cron / control code, the viewer access mode and key, the server API key, the log path and the timezone updater, the scenes and the admin login through `POST /api/frames/1`; a queued *full* deploy lands as the same push), scene activation from the scene sidebar (`set_next_scene` → the push, then `POST /api/frames/1/event/setCurrentScene`, after the runtime is back when the save restarted it), the Assets panel and font sync (`app/utils/admin_api_assets.py`, the runtime's `/api/frames/1/assets*` and `/asset` routes — chunked uploads, device-rendered thumbnails), scene snapshots (`GET /api/frames/1/scene_images/{id}` pulled into `scene_images` on a miss), "Check for updates / Update FrameOS" (`/api/upgrade*`), restart and reboot (`/event/restart|reboot` with the server key). Answered 400 up front: `stop`, `deploy_remote`, `restart_remote`, `clear_build_cache`, `ssh_keys`. Not reachable over the API and therefore hidden in the workspace: the terminal, the Remote, the reboot cron, build artifacts; the SSH section renders its Frame host field alone.
- **Linked frames (the cloud's protocol on a backend).** A Linux frame can be managed by a self-hosted backend over the protocol of `docs/cloud-frames.md`, the backend being its provider (`docs/convergence-todo.md` item 7, stage 1; row flag `frame.linked`, its key, bearer and what it acked last in `frame_link`). The owner mints a claim token (`POST /api/projects/{project_id}/frames/claim_tokens`, `{name?, expires_in_hours?}`, once and for one frame; `GET` lists them, `DELETE …/{id}` takes one back) and gives it to the frame with this backend's address, where it would have the cloud's: the claim code and cloud address of its setup page, or `claim_token=` / `cloud_url=` in `frameos-cloud.txt`. The frame enrolls (`POST /api/frames/enroll`), holds its socket (`/api/frames/ws`, `backend/app/ws/frame_hub.py`) and pulls its service keys (`GET /api/frames/{id}/service-settings`). What the backend changes on it is a row of `frame_command`, kept for a frame that is away: a deploy is `set_settings` (only the keys that differ from what the frame has), `set_schedule` and `set_scenes`, recorded as deployed when the frame acked them all (`app/utils/frame_link_deploy.py`); events, previews, restart, reboot and the update are single verbs. What the backend asks of it (assets, picture, state, scene images, ping) are the runtime's HTTP routes answered over the socket (`app/utils/frame_link_transport.py`, below `_fetch_frame_http_bytes`), so the routes above it are the same for every frame. The settings and verbs are checked against `docs/cloud-frames-contract.json` (`app/utils/cloud_frames_contract.py`, on the generated `cloud_frames_contract_gen.py`). It has no shell, like an admin-API-only frame. The socket may be held by another process than the one that asks: requests, answers and wakes go through Redis (`frame_link_queue.py`).
- Backend embedded device routes are bearer-authenticated device-consumer routes, not local admin UI routes. Do not make the shared frontend depend on them directly.
