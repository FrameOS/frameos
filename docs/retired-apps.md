# Retired built-in apps

A built-in Nim app that gets a repo JavaScript replacement is deleted from the
runtime in the same change, without anyone redeploying, re-editing a scene or
noticing. `docs/retired-apps.json` lists them. (Since 2026.12.4 no runtime
runs a built-in app as Nim at all: a graph is written as one app,
[graph-to-app.md](graph-to-app.md), and a built-in keyword is a case in that
converter. The list below is still how a stored scene and an older runtime
are kept in step, and a keyword the converter stops writing is retired the
same way.)

| retired keyword | replacement | first runtime | why that runtime |
|---|---|---|---|
| `data/immich` | `repo/apps/image/immich` | 2026.10.11 | `frameos.fetchImage` |
| `data/frameOSGallery` | `repo/apps/image/frameOSGallery` | 2026.10.13 | a throw in `get()` fails the node (the painted error) |
| `data/unsplash` | `repo/apps/image/unsplash` | 2026.10.13 | a throw in `get()` fails the node (the painted error) |
| `data/wikicommons` | `repo/apps/image/wikicommons` | 2026.10.13 | a throw in `get()` fails the node (the painted error) |
| `data/googlePhotos` | `repo/apps/image/googlePhotos` | 2026.10.13 | `frameos.remember` (the album list outlives an ESP32 render) |
| `data/openaiImage` | `repo/apps/image/openaiImage` | 2026.10.13 | `app.frame.embedded`, and saving a `data:` URL (the `b64_json` reply) |
| `data/openaiText` | `repo/apps/text/openaiText` | 2026.10.11 | `frameos.httpRequest` |
| `data/haSensor` | `repo/apps/json/haSensor` | 2026.10.11 | `frameos.httpRequest` |
| `data/weather` | `repo/apps/json/weather` | 2026.10.11 | `frameos.httpRequest` |
| `data/beRecycle` | `repo/apps/json/beRecycle` | 2026.10.13 | a throw in `get()` fails the node |
| `render/chart` | `repo/apps/image/chart` | 2026.10.13 | nothing new: an older frame keeps the built-in chart it has |
| `data/eventsToAgenda` | `repo/apps/text/eventsToAgenda` | 2026.10.22 | nothing new: an older frame keeps the built-in agenda it has |
| `render/calendar` | `repo/apps/image/calendar` | 2026.11.5 | nothing new: an older frame keeps the built-in calendar it has |
| `data/icalJson` | `repo/apps/json/icalJson` | 2026.11.6 | `frameos.openLines` and a spooled field reaching a JS app (`byteIter`) |
| `data/clock` | `repo/apps/text/clockStdTimes` | 2026.11.11 | nothing new: an older frame keeps the built-in clock it has |
| `data/xmlToJson` | `repo/apps/json/xmlToJson` | 2026.12.3 | nothing new: an older frame keeps the built-in XML to JSON it has |

The clock's replacement keeps the std/times format its scenes were written in
(`HH:mm`, a port of std/times' `format` in JavaScript); a new scene uses
Clock (`repo/apps/text/clock`), whose format is chrono's
(`{hour/2}:{minute/2}`, the code nodes' tokens), and the samples do. A JS
app's `Date.now()` is pinned with the snapshot harness's clock
(`FRAMEOS_E2E_FIXED_EPOCH`, read in UTC), so the e2e clock stays still.

The replacement runs only on a runtime that has what it `needs`. Firmware
older than `runtime` still has the Nim app, so it is sent the Nim keyword.
Stored scenes only ever hold the JavaScript app.

## The cut

Three moves, one per direction a frame and its control plane can disagree in.

**Everything stored becomes the JavaScript app.** A node naming a retired
keyword becomes a node of the scene-local app the replacement turns into: the
app's `config.json` keys plus `origin` and `sources` under `scene.apps`. The
key is `sceneAppKey`, or an existing entry with the same `origin`. The node's
config, cache and edges are untouched, since the fields keep their names.
A node that carries its own `data.sources` is an edited copy and is left alone.

**Render apps.** A retired render app's replacement is a data app that returns
the image (the chart and the calendar return an SVG sized to the area they
draw into), so a
node of it in the render flow, with an edge into its `prev` or out of its
`next`, cannot just change keyword. The entry's `renderFlow` names what takes
its place: the node keeps its id and its place in the chain as that app
(`render/image`, empty config), and a new node `<id>-<sceneAppKey>` of the
replacement takes the old config, cache and the edges into its fields, and
feeds the image (`fieldInput/image`). A node read as a value just changes
keyword. Going back to an older runtime only changes the new node's keyword,
since the built-in chart and calendar work as values too. The calendar's
`inputImage` (an image to draw on) has no field in the port. In the render
flow nothing read it; a calendar read as a value with an image wired into it
returns the calendar alone, to be drawn over that image by its consumer.

- **Backend:** an alembic migration (frames, their deploy baseline,
  templates), then every door scenes come in by: template import, backup
  restore, scene pulls from a device, and the frame form's save
  (`backend/app/utils/retired_apps.py`).
- **Cloud:** store versions are immutable zips, so nothing is rewritten. Every
  reader converts instead, next to the `origin` stamp: the workspace's
  `scenes.json`, the server render, lint, the converter and the AI tools
  (`cloud/apps/auth-web/src/lib/retired-apps.ts`). The zip download that
  self-hosted backends install from stays raw, because an older backend still
  needs the Nim keyword and a current one converts on import.

**What a device is sent depends on its runtime.** One function per plane,
`scenes_for_runtime` / `scenesForRuntime`, sits on every path to a device:

- A runtime older than `runtime` gets the retired keyword back, and the app
  entry is dropped.
- Every other runtime, and an unknown one, gets the JavaScript app. Unknown
  means a fresh install of the current release, the same rule as the command
  queue's firmware floor.

Where each path learns the runtime:

| path | runtime |
|---|---|
| backend Pi full deploy, SD image, bootstrap | the release the backend installs |
| backend Pi fast deploy, preview upload, frame sync push | the frame's last reported version |
| backend ESP32 pull (`/embedded/scenes`: the saved scenes or a queued preview, the commands ETag) | the version in the board's last bootup line |
| cloud `set_scenes` (assignments, preview pushes) | `frames.frameos_version` from the hello |

A development build reports the version of the release before it, so it is
judged as that release.

**A frame that moves to a newer runtime moves its scenes too.**

- **ESP32 on a backend:** it pulls on every wake. A boot posts its bootup line
  before the first pull, so the pull right after an OTA already gets the new
  form, under a new ETag.
- **Cloud frames:** the hub rebuilds the assigned set when a hello reports a
  new firmware version. If the checksum moved, it pushes the same assignments
  again, keeping the active scene.
- **Linux runtime:** a Pi updates itself (`auto_update`, the admin UI) and
  carries `scenes.json` forward without a redeploy. A scene deployed under the
  old release therefore still names the retired keyword. The Linux runtime
  gives such a graph the replacement from a generated copy before it is
  written as its app (`frameos/src/frameos/retired_apps.nim`
  `withRetiredApps`, asked by `graph_to_app.nim`): the node's keyword and
  the app's entry, and for a retired render app in the render flow the same
  two nodes the planes make of it (`render/image` fed by the replacement).
  The ESP32 and the wasm preview do not carry that copy.

## An app that goes without a replacement

Before such an app is deleted it is taken off offer, a release or more ahead:
`"deprecated": true` in its `config.json` (then regenerate the catalogs, step 6
below). Nothing offers it from then on: the editor's app list and new node
picker, the system apps page, the scene AIs' and both MCP servers' app lists
(`offeredApps` in `utils/sceneApps.ts`, `get_offered_app_configs`,
`searchApps`). A scene that has it keeps working, draws in the editor and
passes the linter, because whatever looks a keyword up still reads the whole
list. Its samples go in the same change, and `docs/release-notices/` tells the
owners. `data/chromiumScreenshot` went faster, the owner's call: taken off
offer and out of the runtime in the same release, 2026.12.4, where a scene
that has it no longer starts (docs/graph-to-app.md "What is not written").

## Adding an entry

1. Ship the replacement as `repo/apps/<folder>/<app>`, the folder naming what it
   returns (`image`, `text`, `json`, `logic`), and make it a faithful port.
   Same field names, so a converted node keeps its config.
2. Add the keyword to `docs/retired-apps.json` and to `RETIRED_APPS` in
   `backend/app/utils/retired_apps.py`.
3. Set `runtime` to the first release with what the replacement needs. For
   unreleased work, that is the next patch after the `versions.json` base.
4. Run `python3 frameos/tools/generate_retired_apps.py`. It writes the cloud's
   table (`retired-apps.gen.ts`) and the Linux fallback
   (`retired_apps_gen.nim`).
5. Add a backend alembic migration that calls `retire_apps_in_scenes`.
6. Delete the built-in app's folder and its case in the converter
   (`sceneGraphToApp.ts`), and regenerate the catalogs
   (`generate_apps_asset_nim.py`, `generateBuiltinApps.mjs`).

A change to a replacement's files needs the generator run again, since the
cloud and the Linux fallback carry a copy. `test_retired_apps.py` fails until
it is.

`docs/retired-apps-fixtures.json` pins both implementations
(`backend/app/utils/tests/test_retired_apps.py`,
`cloud/apps/auth-web/src/lib/retired-apps.test.ts`).
