# FrameOS Repository Guide

## Project overview
- FrameOS is an "operating system for single-function smart frames" designed to run on Raspberry Pi–class hardware with a mix of e-ink and standard displays. The ecosystem includes a backend control plane, a frontend web UI, and firmware/runtime components for the frames themselves. 【F:README.md†L1-L40】
- Typical usage: run the backend service to manage frames, configure hardware-specific scenes, and deploy code or prebuilt scenes to devices over SSH.

## Cloud/backend parity (working rule)
- There are TWO control planes for frames: the self-hosted backend (`backend/` + `frontend/`) and FrameOS Cloud (`cloud/` + `cloud-frontend/`). **Any frame-facing feature or fix must land on both, or explicitly note why it's one-sided** — unless the task says otherwise. When you touch frame panels, frame APIs, device verbs, or provisioning/flashing, check the other control plane before calling the work done. Neither plane builds ESP32 firmware: both flash the signed generic release image, provision over the USB console, and offer the release OTA (`docs/todo.md`, `embedded/esp32/README.md`).
- The frame workspace UI is SHARED code (`frontend/src`), wrapped for cloud by `cloud-frontend/`. A fix that "doesn't show on cloud" is usually NOT a fork — check the `workspaceSurfaces` gating (`frontend/src/scenes/workspace/`) and remember the cloud serves a PREBUILT bundle: auth-web's predev rebuilds it via turbo (`scripts/build-frames-app.mjs`), but a long-running `pnpm dev` session keeps serving the bundle from its start.
- **Two device clients speak to the cloud, and what the protocol says is one C file for both** (`cloud/docs/cloud-frames.md` "One set of rules for both clients"): the ESP32's `embedded/esp32/main/fos_cloud.c` and the Linux runtime's `frameos/src/frameos/cloud/*.nim` each keep their transport, JSON, storage and verbs, and ask `frameos/src/frameos/cloud/fos_cloud_link.h` (a header: the redial window, what a rejection is and the three that demote, a nonce's bounds, the `id` of a message that does not parse, what a status of the enroll and poll routes means) and `fos_url_guard.c` beside it (plain http only to a local host, and the host checked is the host dialed), the runtime through `cloud/link_rules.nim`. A rule both follow is a function there with a case in `main/tests/test_fos_cloud_link.c` and `cloud/tests/test_cloud_link_rules.nim`, never a status or a close code compared in a client (`test_esp32_cloud_link.py` reads both for one); a number that differs by host (how long a redial waits, when its window starts over) is the caller's argument. Written apart, the two had drifted: the runtime dropped a claim at a full account's 403 and ended a link code at a 429.
- **The Pico is the third client, and a thin one** (`embedded/pico/src/pk_cloud*.c`,
  `pk_ws*.c`; `docs/cloud-frames.md` "A Pico from the Add frame panel", "A
  Pico checks in"): it compiles the same `fos_cloud_link.h`, `fos_url_guard.c`
  and the ESP32's `fos_checkin.c`, and walks its own generated profile
  (`pk_cloud_contract_gen.h`). The contract's `thinProfiles` (`pico`) take a
  subset of the full profiles' settings and verbs and never one of their own.
  **A verb or setting a profile does not serve is refused before it is
  queued**: ask `frameServesVerb` / `contractProfileServes` (the SPA's
  `isPicoFrame` and `workspaceSurfaces`, the kits' `CloudSettingsContract`
  `serves` / `takes`), never `=== "esp32"` for "is a board": a Pico is a
  board that is no ESP32 (`frameContractProfile`). A new cloud route that
  sends a verb to "every frame" checks it the same way.

## Where the runtime is going: `docs/greenfield.md`

- The plan from today's runtime to the one we would build now. Decided
  (owner, 2026-12-04): **C is the native language** the runtime moves to,
  **gradually**: Nim stays for now and shrinks by replacement, never by a
  line-by-line translation, and may stay where its checks are what keep code
  safe (a reader of bytes the frame did not make). **Binary size is still the
  first objective**: a step is judged by the ESP32 image first.
  **A port from Nim to C is made for what it gains** (owner, 2026-12-19):
  where it makes the image smaller or the frame faster, never only to change
  the language. At 90 % of the slot that is enough: no port starts for its
  own sake (pixie in C, for one), and when room is needed the more obvious
  wins come first. Looked at again if the image reaches 95 % of the slot.
- **The freeze** (step 0.2): nothing the end state removes gets a new user.
  No new UI in Nim (a built-in scene's UI is JSX); no new JSON text across
  the C↔Nim boundary or into a new native (read the JS object or pass
  values); no new copy of a rule in a second language (a corpus pins an
  existing copy, it does not license a new one); no new per-key settings
  code; no new helper copied between samples. A new native subsystem
  without untrusted input is written in C and called through the boundary
  that exists.
- **An ESP32 setting is a row** (step 5.3): `embedded/esp32/settings-store.json`
  says where each one lives (its `fos_config_t` field, NVS key, console name,
  contract key, frame.json key) and the cloud contract gives its range, enum
  and restart; `generate_cloud_contract.py` writes `fos_settings_store_gen.h`
  and `fos_settings_table.c` walks it for the defaults, NVS, the console's
  `set`, both planes' pushes, the change log line and the hello report. A new
  setting is a row there and in the contract, never a branch in `cmd_set`,
  `fos_settings_apply`, `ws_handle_set_settings` or `fos_config_save`; a key
  that needs code of its own is a row with `customApply` (or in `byHand`, with
  the reason). The generator refuses an esp32 contract key that is neither,
  and `test_esp32_settings_table.py` refuses a table key named by hand in the
  walks. The Linux side was a table already (`validateContractSetting`,
  `frameApiKeyMap`).
- **A scene is an app** (step 1): the rule is "A scene that is one app"
  below. Fields declared once (1.2) is not decided: a one-app scene's fields
  are the scene's, read as `app.state`. Step 1.7 is done: a scene of nodes
  runs on an interpreter in JavaScript ("A scene of nodes" below), so no node
  kind is code in Nim any more.

## The phone apps: `docs/mobile-apps.md`

- `ios/` (SwiftUI, `docs/ios-app.md`) and `android/` (Kotlin, Compose,
  `docs/android-app.md`, the iOS app's twin, screens and all) are
  native clients of BOTH planes. Each is a kit (the transport, the contract
  readers, one service per workspace area: `ios/FrameOSKit`, `android/kit`)
  under its screens. They call the routes the SPA calls, through an
  `apiFetch` of their own (`APIClient` / `ApiClient`: project scoping on a
  backend, `Origin` on the cloud), and never get a route of their own. A
  change to a frame-facing route or payload checks both kits' services too.
  **The two kits are ports of one another**: what changes in one changes in
  the other. (`android-frame/` is no client: it makes an Android device a
  frame, and shares nothing with `android/`.)
- What the SPA decides in shared code the apps never hand-copy: it is
  generated (`generate_deploy_progress_contract.py` and
  `generate_cloud_contract.py` write Swift tables and the Android kit's JSON,
  under the backend suite's `--check`) or pinned by a corpus they all replay —
  `docs/frame-status-fixtures.json` (`decorators/frame.tsx`),
  `scene-form-fixtures.json` (`refreshInterval.ts`, `showIf.ts`),
  `button-map-fixtures.json` (`frameEventMap.ts`), `api-path-fixtures.json`
  (`projectApi.ts`), `server-address-fixtures.json`,
  `render-on-server-fixtures.json` (`renderOnServer.ts`),
  `upgrade-stops-fixtures.json` (`upgradeStops.ts`),
  `frame-update-fixtures.json` (`fleetUpdateLogic.ts`),
  `add-frame-fixtures.json` (`adoptFrame.ts` and the rest of Add frame: the
  doc's section of that name), `battery-fixtures.json` (`batteryForecast.ts`:
  the battery sheet, written by the SPA's functions with `pnpm
  battery:fixtures`). Change the SPA
  function, its two ports and the corpus together; the SPA's runners are
  `cloud/apps/auth-web/src/test/shared-spa/*-fixtures.test.ts`.
- A backend's scene and album installs are its own MCP tools
  (`frame_scene_install`, `photo_album_install`): keep their arguments.
- `ios/bin/test` and `ios/bin/check-ui` run without Xcode; `android`'s
  `./gradlew :kit:test` needs a JDK (and the SDK, for the project to load).
  The **iOS app** and **Android app** workflows (`ios.yml`, `android.yml`)
  build the apps and run them on a simulator and on emulators.

## Tests: CI is the gate, and you watch it

- **You do not have to finish every local suite before opening a PR.** CI runs
  them all anyway and is often faster than a laptop. Run what is quick and
  covers what you touched, open the PR, then **watch CI to the end** (`gh pr
  checks <n> --watch`) and fix what it reports. The work is done when CI is
  green, not when the PR is open: a PR nobody watched is how the cloud job came
  to be failing "all the time". This holds for every suite, the Nim shards and
  the firmware image included.
- **A pull request skips the heavy jobs it provably cannot affect**
  (`.github/ci/changed_areas.py`, the `changes` job of `pull-request-tests.yml`
  and `e2e-docker.yml`): a cloud-only change runs no Nim shards, an iOS-only
  one no Playwright. Every path is relevant unless a rule there says why not,
  so a test that starts reading files of another area (a Nim test reading
  `backend/`, Playwright reading `cloud/`) must take that area off its
  irrelevant list in the same change, or it is skipped for exactly the pull
  requests that break it. Pushes to main run everything. The jobs run on the
  monster pool's 16-core slots from a warm nightly image
  (`tools/gha-runners/README.md`); a full pull request is about five minutes.
- **A red iOS run may have tested nothing**: GitHub cancels a Mac job no
  runner took in 15 minutes. `ios-rerun.yml` runs such jobs again by itself
  (three times, `.github/ci/rerun_unstarted_jobs.py`), never one that failed:
  look at the jobs before the code, and wait for the last attempt.
- **What to run first under `cloud/`, `cloud-frontend/` OR `frontend/src`** —
  including a test file under `cloud/apps/auth-web/src/test/shared-spa/` — is
  `pnpm verify` from `cloud/` when it is quicker than a CI round trip, reading
  its summary. One vitest file, or the frontend's `tsc`, is not the same check:
  `verify` runs lint + **typecheck** + test + build for every cloud package, and
  the auth-web typecheck covers the shared-spa test files themselves (a fixture
  that vitest happily executed failed `tsc` in CI on 2026-09-12, PR #485) and
  the whole shared SPA the cloud bundle is built from. The frontend's own `tsc`
  does NOT cover it: the cloud has its own tsconfig and build.
- Cloud CI (`.github/workflows/cloud-ci.yml`) is **`verify`**, which runs
  `turbo run lint typecheck test build --filter='@frameos-cloud/*' --filter=@frameos/cloud-frontend`, and beside it
  **`integration`**: THREE integration suites against a real Postgres, one
  per leg (auth-web's in three shards): `@frameos-cloud/auth-web`,
  `@frameos-cloud/frame-hub` and `@frameos-cloud/ledger` (the accounting
  kernel — the module whose own todo records a shipped billing bypass, so do
  not skip it). Deploy waits for both. A green `pnpm test` alone proves little, because the integration
  suites are where the interesting failures live. To run them locally, from
  `cloud/`:

  ```
  pnpm verify
  pnpm --filter @frameos-cloud/auth-web test:integration
  pnpm --filter @frameos-cloud/frame-hub test:integration
  pnpm --filter @frameos-cloud/ledger test:integration
  ```

- **Never run two copies of one integration suite at once.** All of a suite's
  files share ONE database and truncate between files (`fileParallelism: false`
  exists for exactly this), so a background loop plus a foreground run will
  produce unrelated "failures" in both. The two suites use different databases
  and may run side by side. If tests you did not touch fail, check what else
  was running before you believe the result.
- **A `verify` failure is often not a type error.** Read the log before
  concluding: the frame/device suites drive fake devices over the real command
  queue with `setTimeout` poll loops, so they are timing-sensitive, and a
  loaded CI runner surfaces races that a developer laptop never does — the
  chunked-upload assertion in `frame-assets.integration.test.ts` failed on CI
  and passed 15/15 locally.
- **When one of those races bites, fix what the assertion measures — do not
  add a retry, a sleep, or a widened tolerance.** The pattern that has already
  caught us: asserting on *all* pending commands for a frame when the claim was
  about one verb. Every asset write also queues an `assets_list` refresh, so a
  frame legitimately has unrelated commands in flight; count per type
  (`fakeDevice().maxPendingOfType(...)`) and record which commands were in
  flight together, so the next failure explains itself instead of printing
  `expected 2 to be 1`.

## A scene of nodes runs on the graph interpreter: `docs/graph-interpreter.md`

- A scene's nodes and edges are run where the scene is, as they were sent: no
  graph is compiled, written as code or changed, on the frame or on a plane.
  A scene of nodes is a scene that is one app, and the app is an interpreter
  in JavaScript (`frameos/src/frameos/js_runtime/graph/*.js`, deflated
  bytecode in the firmware), which draws what the nodes say over the calls
  any app has. Its
  Nim side is `js_runtime/js_graph.nim` and one native, `jsGraph`. There is
  no Nim app, planner or node cache behind it: what a built-in node does is a
  function of `graph/`, and a new node type or edge kind is a case in
  `core.js` (`valueOf`, `flowOf`, `drawOf`) on calls every app has.
  `frameos/src/apps/<category>/<app>/config.json` is the editor's catalog.
- **The scene host models no node.** A scene has one app
  (`InterpretedFrameScene.app`: its own, or the interpreter) and the host
  asks it for one thing, a picture (`app_runtime.picture`). It keeps no
  table of nodes or of apps by node, only the ids its log lines carry
  (`appNode`, `imageNode`). A node's value and its kinds (`Value`,
  `values.nim`) are the interpreter's, in JavaScript: in Nim they are what a
  test asks of an app by itself (`get`, `getDataNode`, under `-d:testing`)
  and a Pi's built-in scenes, and no ESP32 build converts through one. What
  a field of a type holds of a JSON value is `typedJson`, JSON to JSON.
- **A picture the size of the canvas is never made beside the canvas.** A
  photo is decoded where it is shown, words and colors are painted there, a
  picture one node wanted is changed in place and let go once drawn from (the
  doc's "On a board with no room for a second picture"). A new node that
  makes a picture asks for its size through `bounded`. A cached photo with no
  room in memory is fetched again at each render and has to be the same one
  (`bring`, `replay` in `core.js`): a new way to fetch one for a node goes
  through `fetching`.
- **What stands between a render and an app's own code is kept short**: a
  board's render task has 27 KB of stack for a layout, a split in it, the
  scene in its cell and that scene's app. A scene node is drawn once the
  render's own JavaScript is done (`runGraphScenes`), and the test "the stack
  under a render" counts the functions.
- What a node keeps between renders is data in `M`: a board short of memory
  lets the interpreter go before a render and hands `M` to the next one as
  text. A module variable there is lost, and so is what text has no word
  for: a value with a function in it (a tree app's component element) is
  let go at `save` and made again, as a picture is.
- The files are global scripts whose value is a function, with whole-line
  comments, no template literal (`compactJs`) and `var` where nothing tells
  it from `const` (4.8 KB of checks in the bytecode); a part is read by the
  first node that needs it (`PART`).
- **Bytecode the image holds deflated comes through one door**,
  `runtime.nim` `imageInflated` (the ROM's tinfl; zippy on a host run with
  `-d:frameosPreludeBytecode`): the interpreter's files, each inflated when
  an interpreter reads it and let go (13 ms for the core on an S3, 2.5 ms a
  part), and the system apps. `tools/prelude_bytecode.nim` `deflated` writes
  them. The two preludes, which every scene's start reads, are not deflated:
  that is 9 KB for 9 ms a start, and a decision.
- **The time helpers of a scene's own code are JavaScript**: `now()` in the
  core, `format` and `parseTs` in `graph/time.js`, a part read for a scene
  whose code names one. They give what the chrono package gave when they
  were natives over it, its oddities included, and
  `test_js_runtime_helpers.nim` holds them to chrono itself: a token added or
  changed is changed there and in the docs' token tables. They are no app's:
  a JS app has `Date` in the frame's zone.
- `test_graph_interpreter.nim` holds every graph of `docs/graph-fixtures.json`
  and `e2e/scenes` to what it drew, its state and its sleeps
  (`tests/fixtures/graph-held.json`), as a host, a device and a board. A new
  node gets a graph there.
- **Where a scene's JavaScript runs** (`js_runtime/runtime.nim`
  `ensureSceneJs`, docs/scene-apps.md "Where the app runs"): a QuickJS runtime
  of the scene's own where there is room, a realm of its own in one shared
  runtime on an 8 MB board. One QuickJS a scene, never one an app node: the
  scene's own apps are modules in it, each under its node's folder, and its
  interpreter going is its scene's context going.

## A scene that is one app: `docs/scene-apps.md`

- A scene written `"app": "<key>"` with no nodes (the key an entry of its own
  `apps`) IS that app: the runtime sets up none of the graph it stands for
  and renders it with `interpreter.runSceneApp` (the app's `get()` placed
  over the canvas by `utils/place_image.nim`), and `test_scene_app.nim` holds
  that render to the same scene written as its graph. The app is the unit; the
  graph is for the scenes that need one. So: the scene says it is one app,
  and nothing ever takes a graph for one by its shape; a one-app scene is
  never turned back into a graph to be held, edited or run, only for a
  runtime too old to read it. Its fields are the
  scene's, read as `app.state`. A reader of a scene's raw JSON on the frame
  asks `sceneNodes` / `sceneEdges` (`scene_app.nim`), and so does the SPA
  (`utils/sceneApp.ts`, the same corpus). In the editor its `scene.json` is a
  form, no diagram; the three nodes the editor holds for it
  (`utils/sceneAppConvert.ts`: the app editor is keyed by node) never leave
  the editor, and a save, a preview and the AI get the scene as written.
  "Main app" in the scene settings (temporary) picks which of a scene's apps
  is the scene, or none for a diagram; a diagram made one app loses its
  nodes. **Which samples are one app** (the doc's "The samples"): only one
  that is a single app already, a `render` event, one app of its own,
  `render/image`, and at most state nodes handing it the scene's fields (108
  of 168). More than one app, a built-in app beside it, a code node, an
  event's flow or a node's cache, and it stays a diagram: as one app it
  loses the settings of its nodes (an agenda's colors, a calendar's search)
  and writes again in JavaScript what nodes do. 60 such rewrites were made
  and taken back (#1316): do not make them again. A one-app sample has `app`
  and no nodes, its fields the scene's, read from `app.state`, and
  `"frameosVersion"` 2026.12.3 or newer in its `template.json` (the first
  runtime that reads `app`; `repo_scenes.py check` asks for it). A
  JavaScript app's `"files"` permission (pictures anywhere on a Pi) is read
  off its code like the others, `storage: "files"` on `listAssets` or
  `loadAssetImage`: a list written by hand does not outlive a save. Both
  planes hold such a scene as written and
  read its nodes through
  `scene_nodes` (`app/utils/scene_app.py`) / `sceneNodes`. A runtime from
  before `firstRuntime` (2026.12.3, in the corpus) is sent the graph by
  `scenes_for_runtime` / `scenesForRuntime`, where retired apps are lowered
  too: a new path to a device goes through them, and whatever
  posts scenes to the browser's preview worker (a release's runtime, pinned
  on the cloud) goes through `scenesJsonForPreviewRuntime`. The store's
  `scenes.json` route and its zip download serve the graph unless asked
  `?app=1`, because a frame from before `app`, an older app and a zip saved
  by hand say nothing of what reads them: a new first-party reader of either
  asks `?app=1` (a frame whose runtime reads `app` does, in
  `scene_store_linux.nim` and `fos_store.c`: keep the two alike). The scene
  guide teaches the form to the scene AIs. The browser flasher sends a
  standalone board its samples by the release it writes (`scenesForRelease`).

## An app paints what the built-in apps painted: `docs/jsx-ui.md` "The canvas of the render"

- An app can do on the public `frameos` API what a graph of built-in nodes
  does (the graph interpreter is written on it): paint the canvas of the
  render (`frameos.canvas()`), a room at a time, with calls that ARE the
  nodes' code, never a second copy:
  `frameos.text` is the Text app's `run` (`utils/text.nim` `drawTextIn`),
  `frameos.splitBox` the Split app's cells (`utils/split_cells.nim`),
  `frameos.picture` New image's `filledImage`, `frameos.placeImage` Render
  Image's `utils/place_image.nim` (placements, offsets, blend modes, the fit
  on the rectangle drawn), `frameos.qrImage` the QR Code app's picture
  (`utils/image.nim` `qrPicture`) and a camera's still `frameos.videoFrame`.
  A rule of text, of a grid or of a
  placement changes in that one place, and `test_canvas_natives.nim` holds
  the calls to the apps the runtime still has in Nim. They are one native (`jsPaint`): what is drawn
  into comes first, then one options object read where it lies, with one
  word for one thing (`box`, `fit` the placement, `autoFit` the color fit,
  `color`, `opacity`); a new call is a case there, never a wrapper in the
  prelude or a word of its own. **The frame's own address in a QR code is the
  runtime's to write** (`link`, `utils/url.nim` `frameLink`): it holds the
  frame's access key, so no call hands it to a scene's JavaScript as text.
- An app that takes the canvas places the panel's automatic fit itself
  (`ExecutionContext.fitByApp`: a picture where it is placed, text and fills
  left as drawn). A picture an app keeps for later renders is the runtime's
  (`keep`, `frameos.keepImage`, `hasImage`, `releaseImage`), held to the
  memory rules a graph's cache had: what a picture's size is held to and
  which rectangle is fitted show on a board, never on a host with the fit off
  and memory to spare, so a test of them runs as a board too.

## Scene events: the contract is `docs/events-contract.json`

- Event names, payloads, who may emit what (`origins`, an allow-list), the log
  / coalesce / render-after policy and which host has an event all live in
  **`docs/events-contract.json`**; `docs/events.md` is the prose and
  `docs/event-fixtures.json` the conformance corpus. **Never add an event name
  to a list of your own** — not in Nim, C, TypeScript or Python. Edit the
  contract, run `python3 frameos/tools/generate_events_contract.py`, add a
  fixture. `frontend/schema/events.json` is one of the generated files.
- The generator's `--check` runs in the backend test suite
  (`test_esp32_events_contract.py`), so a stale table is a red PR. The fixture
  runners are listed at the top of `docs/events.md`; the Nim one is
  `frameos/src/frameos/tests/test_event_fixtures.nim`.
- Both control planes read the same tables (the backend's
  `events_contract_gen.py`, the cloud's `events-contract.gen.ts`): an event the
  cloud should be able to send needs a `cloud.verb` in the contract, not a new
  `case` alone.
- A scene's own code sends events through one door, `dispatchFromScene`
  (`js_runtime/app_runtime.nim`): the `dispatch` node and `frameos.dispatch`.
  It owns the origin check, the render-during-render guard and the budget.
- **One dispatcher, `frameos/src/frameos/event_loop.nim`, for Linux, the ESP32
  and the wasm preview.** It owns the queue, the origin allow-list, the
  command/event split and the render rule (`renderAfter`); a host supplies an
  `EventHost` and no opinions. **Its rules over an event's number, its origin
  and plain values are C**, one file for every host
  (`frameos/src/frameos/dispatch/fos_dispatch.c`: the two lanes and their
  order, what a full lane drops, which queued event a newer one replaces, a
  render's own dispatches, the render owed, a key or touch on a dark or a
  locked screen, when a locked screen shows its marks, the pulls that make
  safe mode). A new rule of that kind is a
  case there: no JSON, no allocation, an event's name as its `EventId`, and
  what it needs of a payload asked by field number (`GateFields`). What reads
  a payload, a map or a scene, or asks the host, is `event_loop.nim`: the
  routing, the event maps, the built-in scenes. An event waiting in a lane is
  a ref the C holds by a pointer (`put` / `taken`): the loop is one thread's,
  and what another thread sends reaches it as a value through the channels
  (`test_event_loop_threads.nim`). `sendEvent(event, payload, origin)` has no
  default origin on purpose: the producer's entry point says who is talking
  (`eoHttpWrite`, `eoSchedule`, `eoCloud`, `eoScene`, …), never the payload. Do
  not add a `case event` to a host — add a contract column, or a callback to
  `EventHost`. The `EventHost` is the scene host's (the next bullet), on every
  host. wasm does not trap on a nil dereference (address 1 is
  readable) — a green preview check says nothing about one. On the ESP32 the C edge is `embedded/esp32/main/fos_events.c`
  (one function for HTTP, schedule, cloud, console and buttons), and scene
  code runs on the render task alone: what reaches the Nim dispatcher from
  any other task (HTTP, the cloud, the console) is queued for it
  (`fos_events_defer`) — the first HTTP `pointerMove` compiled the scene's JS
  on the 8 KB HTTP task and crashed the frame (2026-10-26). New behaviour
  gets a case in the `dispatcher` section of `docs/event-fixtures.json`
  (`test_event_loop.nim` runs it). **Input** (pointers, keys, buttons) goes
  through `frameos/src/frameos/input_state.nim` (its rules are C, one file for
  every host: `input/fos_input_state.c`; a new rule is a case there) — the cursor, the modifiers,
  the keyboard layout, the gestures, the button holds — and reaches a scene only
  under the names it listens for, old names (`mouseMove`) included as contract
  aliases; the driver side is a struct, never JSON per motion report: an
  `InputEvent` (`input_event.nim`, `applyInput`) from a Linux driver's
  `DriverInputEvent` and from the ESP32's touch, keys and Bluetooth
  (`fos_input_t`, `fos_events_dispatch_input`; JSON only where it leaves the
  render task, `fos_input.c`). The ESP32 compiles the pointer and gesture half too (the reTerminal
  Sticky's and the E1003's GT911 glass, `embedded/esp32/main/fos_touch.c`, queues
  `pointerDown` / `pointerMove` / `pointerUp` on the wire and the render task
  delivers them) and the old-name aliases with them, and since the Bluetooth
  keyboards and mice (`main/fos_bt.c`, `set bluetooth 1`) the keyboard half
  and the relative mouse as well (`movementX` / `movementY`). Bluetooth
  stays off by default and FrameOS is no Bluetooth-qualified product: no
  Bluetooth logo, no "certified" / "qualified", and never a paid plan's
  feature (`embedded/esp32/README.md` "Qualification and licences"). A Linux
  frame pairs them on the same frame page through BlueZ
  (`frameos/bluetooth_linux.nim`, its C `bluetooth/fos_bluez.c` on sd-bus
  loaded at run time: the ESP32's `bluetooth` facts and `bt*` actions, never
  a page of its own) and reads them through evdev like USB ones; a Buildroot
  image ships BlueZ with its bonds on the state partition. `docs/events.md` "Input" is the spec; `test_input_state.nim` and the
  evdev translator's `test_translate.nim` are where a rule gets its test.
  A JS app subscribes in its `config.json` (`events`, `"*"` per the contract's
  `heardByAll`) and hears through `onEvent`: `appsHear` beside `eventListeners`,
  so `sceneListensTo` stays a question no JavaScript answers.

- **One scene host, `frameos/src/frameos/single_scene_host.nim`, for a Pi's
  runner, the ESP32 and the wasm preview** (docs/scene-layouts.md "One host";
  greenfield step 5.1): the scene in front, the others in their windows, the
  layout parked between two scenes, `open` and `close`, a window's start, the
  switch and the `EventHost`. A fix there is a fix for the three, and a rule of
  scenes, windows or their lifetime is never written in `runner.nim`,
  `embedded_runtime.nim` or `wasm_main.nim`. A Pi's runner holds one on its
  thread and hands it what is a Pi's own: callbacks (`definitionOf` its
  registry, `runScene`, `failed`, `tellsEverySwitch`) and four of the
  dispatcher's answers replaced after `start()` (`sceneFor`, `selectScene`,
  `secretFields`, `holdsScene`). What only a Pi needs there is under `when not
  defined(frameosEmbedded)`, or a proc no ESP32 code calls, and the image has
  no byte of it. Still each host's own: its render pass, and with it the
  locked frame's (`runner.nim` `renderSceneImage`, the host's `renderScene`).

- **Two event maps, one rule shape** (`docs/events.md` "Event map";
  `event_map.nim`, applied by `event_loop.nim` on every host). The
  **frame's** (frame.json `eventMap`; `event_map` as a frame column, a cloud
  `set_settings` key and an ESP32 NVS slot; "Button actions" in Settings,
  `utils/frameEventMap.ts`) binds a key to the frame whatever scene shows —
  a rule with `emit` replaces the press (origin `eventMap`), the scene never
  hears it; every hardware preset's map is the button standard's
  (docs/buttons.md, below), never written by hand. A Linux frame never given
  a map runs its device's:
  every HyperPixel's and HDMI screen's left/right edge swipe is `back`/`forward` (the scene's
  own, never a scene switch), up from the bottom
  the scene switcher and down from the top the frame page (as the SenseCAP
  preset does), every Inky Impression's A to D the standard's
  (`frameos/device_event_map.nim` and the SPA's `deviceEventMap`, pinned
  together by `device-event-map.test.ts`). `setCurrentScene {direction}` is resolved by the
  dispatcher (`walkedTo`: category by category, as the scene list groups them,
  a category's scenes in the host's `sceneOrder`), never by a host. **An installed
  scene's** map is the install's, never the scene's: `eventMap` beside
  `nodes`, the backend keeps it on the `frame.scenes` entry (the MCP
  `frame_scene_update` carries it over), the cloud on the assignment row
  (`event_maps`, by runtime scene id; `scene-event-map.ts` stamps it into
  the push), the SPA strips it with `origin` before any publish
  (`cloudFrameScenesSave.ts`) and templates never carry it; the dialog is
  "Map buttons" in the scene menu (`buttonMapLogic.ts`,
  `utils/sceneEventMap.ts`). A scene update must keep it on both planes.

## Buttons: `docs/buttons.md` is the standard

- Every board's keys play five roles (Action `primary`, Next/Prev, Back,
  Home `menu`, Screen), each a press and a hold, **no double or triple press
  in any default** (two presses are two presses; a press is delivered at its
  `up`, and only a key some rule binds a `doublePress` of waits). Holds are
  the frame's: Action held talks (a microphone) or is Home, the arrows held
  walk the scenes, Back held and a Home key pressed are the scene list, a
  Home key held the scene's settings (the X4 Pro's Home pad only ever goes
  home, `sceneSwitcher {stay: true}`: over the list it does nothing). A board with no Back key gets one from
  two keys held together (`input_state.nim`, only where a map binds Back by
  role), but never from the page keys of a reader held in the hand: the
  Sticky's UP and DOWN and the X4 Pro's LEFT and RIGHT held together are
  their screen lock, and a swipe is their Back (Prev and Next squeezed to go
  back is nothing anyone guesses). A board with a Home key gets no second one
  (its Action key held is the scene's), and the X4 Pro's page keys held alone
  are the scene's too (`page`), never another scene; pressed together they
  turn its light off and on (`toggleLight`, docs/buttons.md "The light": a
  device command the firmware carries out, not `toggleScreen`, after which the
  next key only wakes the screen), and locking the screen puts it out until the
  unlock (`EventHost.screenLocked`, `fos_screen_lock`). A key that points somewhere is configured
  as its direction (`left`/`right`/`up`/`down`) and delivered as `next`/`prev` through the
  frame's rotation (`facing`). A `next`/`prev` press no scene hears is its
  `forward`/`back` (`event_loop.nim`).
- **One function makes every preset's map**: `default_event_map` in
  `backend/app/utils/button_standard.py`, from `EMBEDDED_BOARD_KEYS` (every
  key of every preset and its role) in `embedded_firmware.py`.
  `frameos/tools/generate_board_keys.py` writes the copies (the firmware's
  `fos_board_keys_gen.h`, the SPA's `frontend/src/generated/boardKeys.gen.ts`,
  the Linux devices' `device_event_map_gen.nim`); the backend suite runs its
  `--check`. Change a board in the backend and run the generator; never edit a
  copy, and never add a hand-written map. An ESP32 sends each key's role with
  its edges (`fos_board_key_role`). The firmware finds its voice key by label,
  so a voice rule always names a label. A press is level 0 on every host: a
  board whose keys connect to 3.3 V says so in `fos_board_extras`'
  `keys_high` (the Good Display ESP32-133C02), and `fos_buttons.c` alone turns
  the level round, for the poll and for the wake from a deep sleep.
- **The screen lock** (docs/buttons.md of that name): two keys a board marks
  `lock` (the Sticky's UP and DOWN, the X4 Pro's LEFT and RIGHT) held emit `screenLock`; the dispatcher
  keeps `locked` and lets nothing at the frame through but a frame-map rule
  that unlocks. **A locked frame sleeps**: the dispatcher drops the scene's
  own render asks (`asleepTo`), and a host's pass draws the lock's picture
  once (`screen_lock.nim` `lockPictureDue` / `finishLockPass`: the scene it
  was locked on, faded, or the payload's `scene`, with the marks as `icons`
  says: always, after a touch, never) and says its next pass is a day off.
  An ESP32 deep-sleeps at once and keeps the lock through it as values in
  RTC memory (`fos_screen_lock`: the rule of the frame's map it was locked
  by and that rule's keys, which alone wake it; `frameos_nim_restore_lock`
  at the wake; a lock from anywhere else keeps no look). The marks are drawn
  where the rule says its keys are: without `keys` there are none. A new host
  makes its locked pass the same way; a new input path goes through
  `processInput`; a new producer of renders must not wake a locked scene.

## The schedule and its loops: `docs/schedule.md`

- A loop on a frame's schedule is N ordinary `setCurrentScene` entries of one
  start with `every` and `at` (and `loop`, the panel's id for them), never an
  entry of a new kind. When an entry is due is one rule off the clock alone:
  `frameos/src/frameos/schedule/fos_schedule_due.h` (a Pi and the ESP32) and
  its port `frontend/src/utils/scheduleLoops.ts` (the panel, the cloud's
  virtual frames), held together by `docs/schedule-fixtures.json`. Whatever
  lists a schedule goes by `scheduleRows`, and a change to a loop writes all
  its entries (`numberedLoop`).

## System apps: `docs/system-apps.md`

- The frame's own screens are JSX apps shipped in the image and run in the
  **system runtime**, a QuickJS runtime of their own whose heap no scene can
  take (an ESP32's is an arena of PSRAM reserved at boot,
  `fos_system_heap_reserve`, `FOS_SYSTEM_HEAP_BYTES`): a scene that used up
  its JS heap leaves them working. One is a folder under
  `frameos/src/system/apps/` (scene.json, config.json, app.tsx), registered
  by `system/apps.nim` and started by id (`systemSceneExport`); its scene has
  `systemApp`, and the ESP32 holds it as deflated QuickJS bytecode that
  `tools/prelude_bytecode.nim` writes (rerun it after changing an app: the
  build refuses a stale one). There are three: the scene switcher, the scene
  settings with the frame page, and an ESP32's status screen (the setup
  hotspot's too). What such an app needs from the host is an `app.frame` key
  any app could read (the status screen's facts are `app.frame.status`) or
  an operation of `frameos.frame` that only a system app gets
  (`frameos/frame_page.nim`: the settings' own), never a native of its own,
  and its state is the scene's (an interpreter may go between renders).
  Tests: `frameos/src/system/apps/tests/`, which also run from the bytecode
  (`-d:frameosPreludeBytecode`).
- **The status screen is the one a frame cannot do without**, so the
  firmware keeps its lines of 5x7 text (`main/fos_status_screen.c`) for when
  the app did not draw: `renderStatusInto` (`embedded_scene.nim`) raises
  `StatusScreenError` and the render FAILS with no error frame
  (`statusScreenFailed`, `embedded_main.nim`), because a frame of error words
  reported as drawn hid the setup hotspot's passphrase (found on a board,
  2026-12-17). A new way for that render to end keeps it failing.

## The scene switcher: `docs/scene-switcher.md`

- `system/sceneSwitcher` (the contract's `scenes.switcher`) is a scene built
  into every runtime, a system app (above): `frameos/src/system/apps/sceneSwitcher/`,
  every scene on the frame as a tile. The `sceneSwitcher` scene command opens it
  and the dispatcher resolves it (`event_loop.nim` hands it `state.from`;
  while it shows, either command goes back there, but its header's gear,
  `sceneSettings {page: "frame"}`, opens the frame page, shown only while the
  frame offers one; over the settings it is the list, settings opened from the
  list go back to the list, and on a desktop the other one opens beside), never
  a host. An ESP32 that takes taps and on which nothing was ever picked (no
  remembered scene, none marked `default`) starts on it as the frame's home
  (`state.home`: no Close, back stays; `fos_boot_scene_home`,
  `openHome`; doc section "The frame's home"). It is a JSX app in the
  system runtime, lists the
  host's scene order through `sceneSwitcherListing`, grouped by category as
  the desktops group theirs, in one list that scrolls (no pages); the Linux
  host still keeps each scene's last snapshot (`sceneSwitcherThumbnail`,
  `frameos/scene_switcher_linux.nim`, no longer drawn; an Android frame keeps
  the PNGs in `scene_image_store.nim`, in RAM, never on its eMMC, every other
  host writes the files); it is a folder's icon
  view (Explorer's, Finder's: an icon over its name, one size, more of them
  in a bigger room, compact category groups: `grid` in its app.tsx), and every
  desktop of windows opens it as its window of every scene, in its theme;
  fast panels get a dark grid, e-paper
  black on white with the keys walking an inverted highlight that the list
  scrolls to. A tile held opens its menu (doc section "A tile's menu"): the
  favourites, the list's first group, are the frame's own like its layout
  choice (state `frame-favourites`, `frameos.frame('favourites')` in
  `frame_page.nim`, told to no plane), and Update / Remove go through the
  store's host (`frameos.storeAction`), Show in store through the Scene
  store's public field `open`.
- Both built-in scenes are drawn in the layout of the scene they were opened
  from (`state.layout` from the dispatcher, `ownRun` / `builtInRunner` into
  `interpreter.runEvent`; `docs/scene-layouts.md`). A new one goes the same way.
- It is never persisted on any host (no `scene.json`, no ESP32 `last_scene`
  or `pending_scene`, no state file) and is in no scene list: test with
  `isBuiltInScene`. `single_scene_host` runs every scene through its export
  (`init` / `runEvent` / `render`), so a built-in scene needs nothing more
  from the ESP32 or the preview, and `fos_scenes.c` applies one without a
  slot. A new built-in scene goes the same way, not into a host.

## Scene icons: `docs/scene-icons.md`

- `settings.icon` is ONE SVG path in a `0 0 24 24` box, filled (nonzero) with
  the color around it, at most 1024 characters: nothing else. What is not an
  icon is no icon, never an error. The rule is `scene_icon.nim` and
  `utils/sceneIcon.ts`, pinned by `docs/scene-icon-fixtures.json`; change the
  two and the corpus together. Every host lists it in `app.frame.scenes`
  through `listingItem` (an ESP32 off its scene index, `make_entry`), and the
  switcher draws it on its tiles. An SVG becomes one path in the editor alone
  (`utils/svgToSceneIcon.ts`), never on a frame.
- `settings.category` is the category's NAME as text ("Photos", "Clocks & time"),
  picked from the store's titles in the editor and listed as `category` the
  same way. Nothing on a frame maps it or checks it: no ids, no table, no rule
  (an ESP32's scene index only keeps one of 128 bytes or fewer, through the
  icon's `keep_text`); the desktops trim it and group by the text itself
  (`grouped`), and a store version whose scene names a store title is filed
  under it. A new repo sample names its category.
- `settings.opens` is the file types a scene opens, their extensions as text
  ("pdf", "txt md json"), listed the same way (`opens`; an ESP32's index keeps
  128 bytes or fewer). The Files app sends such a file to the scene that
  names its kind earliest in its list (then the first in the frame's order:
  Writing's "md txt" before the Code editor's code and data, "txt md" last)
  as `setCurrentScene {sceneId, state: {file: "<storage>:<path>"}}`:
  a scene that says `opens` has the public field `file` and sets it back to
  "" once open (docs/scene-guide.md, docs/scene-store.md "The Files app").

## Scene settings on the frame: `docs/scene-settings.md`

- `system/sceneSettings` (the contract's `scenes.settings`) is the other
  scene built into every runtime, a system app (above),
  `frameos/src/system/apps/sceneSettings/`:
  the public fields of the scene showing as a form (the JSX layer's fields,
  keyboard on the screen and scrolling list, `docs/jsx-ui.md`). The
  `sceneSettings` command opens it and the dispatcher resolves it like the
  switcher's, handing it `state.from` plus that scene's `fields` and `values`
  read BEFORE the switch (an ESP32 lets the scene go while the panel shows).
  Save is `setCurrentScene {sceneId: from, state}`, which every host already
  applies to public fields; the same command again, or `sceneSwitcher`,
  goes back unsaved.
- Bound to a Home key held (docs/buttons.md; the generated maps). A swipe
  down from the top in every touch preset and the scene list's gear open the
  frame page (`sceneSettings {page: "frame"}`), whose first row, Current
  scene, is the scene's form (Back from there is the list). Both
  built-in scenes go through `isBuiltInScene`; a third goes the same way.
- The **frame page** (doc section "The frame page"; a gear left of Save opens
  it from a form opened straight over its scene, and no page under it has a
  gear, the Current scene form included): a list, Render again / Restart FrameOS / Reboot over a row per section, each
  saying how it stands and opening a page of its own (Wi-Fi, Display, Layout,
  Sounds, Power, Date and time, Updates, Managed by, Service keys, About: the
  state's `section`, `Sections` in the scene; Back is one step, a section's
  Save stays on it, and a new section is a row and a case in `frameFields` /
  `frameList`, never more on one page), About saying what the frame is (the
  host's `about` facts as numbers, every word and unit the scene's; doc
  section "About"), Updates offering an ESP32 its release whoever holds it (a
  frame no plane holds asks the cloud's public manifest as nobody, `fos_ota.c`
  `release_source` and `cloud/apps/auth-web/src/lib/firmware-ota.ts`, and only
  when somebody at the frame asks: never give such a frame a timer or a
  background check), and on a frame no plane holds Managed by's Link to cloud / Link to backend:
  one page for FrameOS Cloud (the device flow) or a backend (scope `adopt`,
  exchanged at the frame's `POST /api/adopt`), each its code, a QR code and
  Cancel, the cloud's also its server and a Cloud address to change, and a
  stopped link saying why with Try again, and on a frame a plane holds Unlink,
  asked twice (doc sections "Unlinking" and "Connecting the frame": both codes are presence codes,
  shown on the page, and no picture is kept while one shows; keep the
  Pi's `adopt_routes.nim` and the ESP32's `fos_http.c` alike). The page is
  built in the scene from FACTS a host hands over through three hooks
  (`frameSettingsRead` / `Apply` / `Action`): the ESP32's
  `main/fos_frame_settings.c` (via `embedded_runtime.nim`) and the Pi's
  `frameos/frame_settings_linux.nim` (portal Wi-Fi code on its own thread).
  Its Wi-Fi section turns a Pi's setup hotspot on and off and joins a network
  while it is on (doc section "The setup hotspot"): the radio is the hotspot
  then, so what it is on is never `wifi.ssid`, the network picked is `asked`
  until the frame is on it, and a failed join raises the hotspot without
  taking the page away. No ESP32 has the switch: its hotspot parks the page.
  The screens a frame shows with no scene of its own lead there by a button
  where something can tap it (an ESP32's are the status screen's app,
  `system/apps/statusScreen/`, a Pi's `utils/status_screen.nim` draws, and
  `frameos/status_buttons.nim` is what a Pi's do): the status screen's
  Settings beside Scenes, and the Pi's setup hotspot's "Set up Wi-Fi here".
  Words go in the scene, never in a host. Its buttons send the contract's
  device commands from the origin `panel`. A touch frame boots without
  waiting for its network and never opens a hotspot in its scene's place: the
  page is where it joins (doc section "A boot that does not wait for the
  network"). An ESP32's rule is `fos_wake_wifi_plan` (`fos_wake.c`,
  host-tested): the LCDs and the fast e-paper of the Sticky and E1003 join
  behind the scene, a sleeping e-paper board's timer wake holds its one render
  for the join until a touch or 45 s, and one with no network saved and no
  scene opens on the page. A Pi's is `boot_network.nim`: a HyperPixel checks
  the network behind its scene, unless its frame says `networkCheckOnTouch`.
  **No plane is ever told the Wi-Fi network** (a
  backend learns the address alone); rotation and scale set there are ADOPTED
  by the plane: the cloud mirror follows `hardware.rotate` / `renderScale`,
  a backend the `settings:frame` log line (`frame_settings_adopt.py`). The
  plane can turn the page off (`frame_settings_on_screen`); the device keeps
  the last word (a Pi's `frameos-settings-unlock` file on the boot partition,
  an ESP32's `set settings_unlock 1`). Its **Service keys** page (doc section
  of that name) is where a key is typed on the frame: the frame's own (a Pi's
  `state/service_keys.json`, an ESP32's NVS `svc_typed`), never told to a
  plane, and over the plane's field by field where `jsGetSetting` reads them
  (`frame_service_keys.nim` `withServiceKeys`): a new reader of service keys
  goes through it.
- On a desktop (`builtInScenesStay`: the windows of a Pi, an ESP32 or the
  browser) every scene's settings are an instance of their own,
  `system/sceneSettings#<scene id>` (contract `scenes.settingsWindow`,
  `event_loop.settingsWindows`), and the plain id is the frame page's one
  window. A reader of built-in ids asks `isBuiltInScene` / `isSceneSettings`,
  never `== SceneSettingsId`; the firmware's C reads the prefix too
  (`FOS_SCENE_SETTINGS_WINDOW_PREFIX`, `is_built_in_scene` in `fos_scenes.c`).

## Scene previews on a frame: `docs/scene-previews.md`

- A scene a frame shows for now without holding it in its saved or assigned
  list (the editor's "Preview on frame", an ad-hoc `set_scenes` push) is
  reported by both planes as `scene_preview` on the frame while that push is
  the newest scene set, and the scene list draws it as a preview row with
  "Install" and "Discard" (confirmed: a discarded preview is gone for good).
  **A preview rides along**: a scene push without a preview of its own (a
  deploy, the list pushed again) carries the standing preview's scene with
  it, so the frame keeps showing it through pushes and reboots; only a push
  that holds a scene of that id (Install), or a Discard (`DELETE
  …/scene_preview` / `/scene-preview`), ends it. Each plane keeps ONE scene
  bundle per frame (the backend empties older `_preview.scenes`, the cloud
  spends `scenes` on ack); the preview's name, source and shown scene outlive
  the bundle. A new pusher sets `source` and goes through the same two
  routes, never a store of its own.

## The scene store on a frame: `docs/scene-store.md`

- **Scene store** is a scene (`repo/scenes/samples/Scene store`, one JSX app),
  and so is its sibling **Files** (id `asset-browser`). The app has the words and keeps
  where it is in a private disk field (`spot`), so it reopens on the same spot
  after a preview; the host has the facts and does the network off the render
  task: `frameos.store()` / `frameos.storeAction()`
  (`frameos/scene_store_hooks.nim`; `frameos/scene_store_linux.nim` on a worker
  thread, `main/fos_store.c` on the request task, `fos_js_io_run`), and it draws the scene that
  asked again when it is done, if it still shows. A new action is a host's on
  both; a word is the app's. A runtime with no host (a board rendered on its
  plane, a virtual frame) answers null and the app installs nothing. The
  browser preview's host previews and installs nothing
  (`frameos/scene_store_preview.nim`, `previewOnly`): a store scene loads
  beside the page's scenes, and the page's scene select follows the runtime
  (the worker's `sceneInfo`).
- **A FrameOS is offered the newest version of a scene it runs, not the newest
  there is** (doc section "The version a frame gets"): one module,
  `cloud/apps/auth-web/src/lib/store-offered.ts`, picks it for every listing
  asked with a version (the versioned `repository.json` a backend tracks, the
  store's browse, the listing for frames) and for every install, update and
  preview the cloud sends. A new listing or installer goes through it, and a
  client that fetches a scene itself says its FrameOS (`&frameos=`), or it is
  listed one version and handed another.
- Browsing is the app's own `fetch` of the store's listing for frames
  (`/api/store/device/scenes`, from the host's `url`; 24 a page while it scrolls and a screenful on e-paper, `prefer=fast` / `without=fast,linux`
  from what the scene needs, `frontend/src/utils/sceneNeeds.ts`, never a category). A layout is tried: a `preview` with
  `show: false` and then the frame's own layout choice (`storeAction('layout')`, `app_runtime.nim`); Keep installs it
  around every scene (doc section "Trying a layout"). The store front's first split is Scenes | Layouts; a layout's
  shelf is its kind, never a stated category (`categories.ts`, doc section "Categories"). A change is asked of the frame's plane (`POST
  /api/frames/{id}/panel/scenes`, cloud `panel-scenes.ts`, backend
  `panel_scenes.py`, which a Pi reaches at `/api/panel/scenes`): public store
  scenes only, no service key ever granted, refused
  while the settings on the screen are off; `show: false` installs without
  leaving the store. **On the frame, whoever is there is the boss** (owner,
  2026-12-25): what a scene may do there is said (`asks`, on the listing and on
  `updates`), never a refusal that sends them to the control plane. Only a frame with no plane installs by itself. Keep the
  two routes alike. `frameos.storeAction` is for an app whose config.json
  `permissions` has `"store"` (a red tag, detected on save like `"frame"`
  and `"code"`; `storeGrant` in `app_runtime.nim`, one gate for every host).
- **An app's config.json is read one way: `docs/app-config-fixtures.json`.**
  Strict JSON, an object, at most 32 containers deep, or it is no config:
  the runtime gives such an app nothing (`utils/strict_json.nim`; std/json
  alone reads comments and trailing commas, which no plane's parser does),
  and both planes refuse to save, import or publish a scene that carries one
  (`sceneAppConfigProblem` in `utils/sceneAccess.ts`, the backend's
  `utils/app_config.py`). Never read `permissions` or `settings` out of a
  config.json with another parser; the three runners replay the corpus.
- **What a scene shows it may do is never less than what a frame gives it:
  `docs/scene-access-fixtures.json`.** The tags an owner sees before a scene
  goes on a frame (and the store's risk flags, and what a save from the
  frame's screen may not widen) are read on the planes
  (`utils/sceneAccess.ts`; `declared_grants`, `panel-code-grants.ts`); what
  its code is then given is read in the runtime, off the same JSON by
  another reader. Where the two parted, a scene ran with a permission nobody
  saw. So the runtime replays the corpus
  (`test_scene_access_fixtures.nim`: a scene's grants are inside its flags),
  the planes' reader takes every reading a frame in the field has had
  (`sceneNodeIs`, `nodesAsRun`), and a change to how the runtime finds a
  node's kind, an app's files or a scene's one app (`readNode`, `readScene`,
  `appSourcesFor`, `initGraph`) is a case there first. A node's kind is its
  `type` and nothing else, in the runtime as on every plane.
- **A store zip's scenes.json is found by one function**, the cloud's
  `src/lib/scene-zip.ts` (the file beside the shallowest template.json): the
  checks at publish and every reader of a stored zip. A new reader goes
  through it, never its own walk of the entries.

## A field that reads a service key: `docs/scene-guide.md` "Service keys"

- `"settingsKey": "openAI.apiKey"` on an app's field (or a field of a scene
  that is one app): while it is empty the app reads the account's key in its
  place, off `app.config` / `app.state`. **The key's value is in the getter
  alone** (`settingsLinks` / `settingAt` in `app_runtime.nim`, `configOf` in
  `graph/core.js`), never written into state, a config or a log line. It goes
  through the app's `settings` list as `getSetting` does, which a save fills
  (`withAppPermissions`), so grants, tags and what a plane ships know nothing
  new. A state field of a scene of nodes has none: any code node reads it.

## Service keys: `docs/service-keys.md`, the table `docs/services.json`

- **The services FrameOS knows are one table**, `docs/services.json`: each
  one's settings group, words and fields. `python3
  frameos/tools/generate_services.py` writes the copies (the backend, the SPA
  and with it the cloud, the frame page, both phone apps; the backend suite
  runs `--check`). Never list a service or its fields by hand. A field only the
  control plane uses (`openAI.backendApiKey`) is a `planeFields` entry, and no
  frame or preview is sent one; a settings group that is no service goes on
  `otherGroups`.
- **Any other name is a service of the owner's own** (`todoist.token`): a
  settings group like the known ones on both planes, the wire and the frame,
  with no code anywhere. Every field of one is a secret: masked, sealed on the
  cloud, never logged. What may be a name is one rule (`utils/services.ts`,
  `app/utils/services.py`, the two kits' `Services`), pinned by
  `docs/service-key-fixtures.json`; the frame has no list, it takes what its
  plane sends.
- **A browser preview is handed the services its scenes declare**, read in one
  place (`utils/sceneServices.ts` `declaredServices`, `previewServiceSettings`;
  docs/service-keys.md): a new preview goes through both, and asks the settings
  route for those alone (`?reveal=1&services=…`), never for all of them.
- A form that shows or saves keys draws the cards of `ServiceKeyCards.tsx`
  (the settings page and the on-device admin), never one of its own.

## A scene reads the service keys it was granted

- The keys a plane sends a frame are one set, every scene's groups together,
  so each scene is sent with its own list, `origin.settings` (the cloud's
  `withSceneSettingGrants` off the assignment's grant, the backend's
  `with_setting_grants` for store scenes), and `getSetting` gives it those
  alone (`FrameScene.settingGrants`). No list is no bound: the owner's own
  scenes on a backend, a scene put on the frame by hand, an older plane. A key
  typed on the frame is every scene's. A new way to send scenes to a frame
  goes through those two functions, or a store scene reads what another was
  given.

## The terminal: `docs/terminal.md`

- **Terminal** is a scene (`repo/scenes/samples/Terminal app`, id
  `terminal-app`, one JSX app), not a built-in: the commands and their words
  are the app's. It stands on ONE native, `frameos.frame(op, arg)`
  (`jsFrame` in `js_runtime/app_runtime.nim`): the frame page's hooks
  (`frameos/frame_settings_hooks.nim`), so it can do what the page can and
  nothing more. A new power is a hook the frame page has too, never a second
  door. Flash is the budget: the bridge is about 1.3 KB on the ESP32 image.
- Only an app whose config.json `permissions` has `"frame"` (detected from
  `frameos.frame(` on save, `utils/sceneAccess.ts`, a red tag), and only while
  the frame offers its page. The desktops find it like the store
  (`appIs('terminal-app', 'terminal')`): keep the four alike.

## The code editor: `docs/code-editor.md`

- **Code editor** is a scene (`repo/scenes/samples/Code editor`, id
  `code-editor`, one JSX app): a scene's files (scene.json, each app's files,
  each code node's code) read and changed on the frame, and the plane's scene
  AI asked for a draft. It stands on ONE native, `frameos.code(op, arg)`
  (`jsCode`; hooks in `frameos/scene_code_hooks.nim`, hosts
  `scene_code_linux.nim`, `main/fos_code.c`, `scene_code_preview.nim`), only
  for an app whose `permissions` has `"code"` (red tag, detected from
  `frameos.code(`) and only while the frame offers its page. The scene
  settings' Code button opens it on a scene (its public field `open`).
  It also opens a folder of the frame's storages (Open folder: the tree,
  any text file read and saved) through the asset calls alone, under
  `"assets-write"`, which works where the scenes are off: never a
  `frameos.code` op for files.
  A file is a virtualized list built from the JSX layer alone (doc section
  "The file open"): a box that scrolls, as tall as the file, holding only the
  lines around `scrollTop` as one `<textarea>` colored by its `<span>`s,
  slid by `onScroll` one end at a time so the field keeps its caret, its
  wrapped rows measured by `frameos.measureText` (the field's own
  typesetting) so the line numbers and spacers are exact. A
  feature it needs from the runtime is a JSX feature for every app
  (`docs/jsx-ui.md`), never an editor native.
- The plane's half is `POST …/panel/code` (backend `panel_code.py`, cloud
  `panel-code.ts`): `ask` is the voice chat's scene builder asked `typed`
  and saves nothing; `save` never widens what the scene may do (`needs_owner`:
  the permissions and settings its apps declare against the saved scene's).
  Keep the two routes and their codes alike.

## The ESP32 image's size: `docs/esp32-image-size.md`

- Flash is the budget (the 8 MB layout's 3520 KB OTA slot), and every cut is
  in that doc with what it measured: read it before proposing one, and add
  to it. Three decisions stand: QuickJS keeps its Unicode tables and its
  built-ins (Atomics, Proxy, the ES2025 additions: measured 2026-11-24 and
  kept), and a Defect stays catchable (no `--panics:on`): with the desktops
  a failed node must not take the other windows with it.
- **Where an object stands is `embedded/esp32/link_order.txt`** (S3): callers
  near what they call, because a `CALL8` is 3 bytes and reaches 512 KB and a
  longer call is 6. A new module needs no line (the file's `*` stands for
  it). It names objects of newlib, cJSON and four ESP-IDF archives too, what
  FrameOS's code calls from everywhere (`NEAR_ARCHIVES`), but never an
  object ESP-IDF's own linker script places (its code may belong in IRAM):
  `optimize` leaves those and `link_order.py verify`, which the build runs,
  refuses an order that names one. `ci_build_image.sh` prints how many calls a build left long
  (`link_order: ...`); when that climbs, or before a release, run
  `tools/link_order.py optimize --build-dir <build> --out link_order.txt`
  on a finished build and commit the file. Stale costs bytes, never
  correctness. QuickJS's hot functions stand together at the head of its
  code (`embedded/esp32/quickjs_hot.txt`, written by `tools/quickjs_hot.py`
  from a host profile of the CPU benchmark): spread over its 330 KB they
  shared the 32 KB instruction cache's sets by chance, and any change
  anywhere moved the JSON benchmark between 480 and 560 ms (452 together).
  Run the tool when QuickJS or the benchmark's loops change.
- The image is assembled and linked without branch-target alignment
  (`-mno-target-align`, `--size-opt`); the modules at -O2 because their loops
  are the frame rate keep the assembler's (`FRAMEOS_NIM_HOT_MODULES`,
  `quickjs_hot.c`). A module that becomes hot goes on that list, and the PR
  says what it cost. The others, and `main`, are built without five -Os
  passes that cost bytes there (`FOS_COLD_OPTIONS`, the project's
  CMakeLists.txt; the ESP32-S31's set is the three of them that cost RISC-V
  bytes): a new FrameOS component of C that no loop waits on takes
  them too. A command line's `-fno-` holds inside GCC's `optimize("O2")`, so
  a proc marked `{.hotLoop.}` names the five again: one constant,
  `frameos/hot_loop.nim`, for every module that has such a loop. In an -O2
  module, what no loop waits on is marked `{.rarely.}` (pixie's `common.nim`:
  GCC's `cold`, that proc compiled for size), and in `pixie/paths.nim` that
  is the rule: a proc added there is marked, or named among the loops in
  `test_esp32_nim_hot_modules.py` with the profile that says so. Never mark
  what a loop's proc calls before its loop or in it: the compiler takes a
  call of a cold proc for one that seldom happens and lays its caller out
  so. The other way round (a module built for size, its loops
  `{.hotLoop.}`) is not the same code, and on RISC-V not -O2's at all
  (the doc's "The rasterizer's setup is built for size").
- `build_nim.sh` drops the error check Nim writes after a call that cannot
  raise (`drop_nim_dead_checks.py`: a proc that reaches a raise, an indirect
  call or unknown C is never clean; the flag is followed through each proc,
  and a `=destroy` that may raise is named in the build log and costs 6 KB),
  writes a string or a seq let go as one
  call (`call_nim_frees.py`, `fos_nim_free.c`: the owner's ask, 2026-12-25;
  it keeps the list of -O2 modules the component has, held together by
  `test_esp32_call_nim_frees.py`) and folds what Nim writes once per C
  file: inline helpers (`fold_nim_inlines.py`) and string literals
  (`fold_nim_strings.py`). The archive's byte-identical functions (hooks of
  same-shaped types, generics per module) fold after it is made
  (`fold_identical_code.py`, the hot modules kept), and the vendored e-paper
  drivers' identical helpers at the copy step (`fold_panel_helpers.py`).
  A function whose address is compared, or that something outside the
  archive names, must stay out of the fold: the tool refuses any use that is
  not a call or a Nim type descriptor's.
- Nim's C is read through `components/frameos_nim/fos_nimbase.h`, which
  `build_nim.sh` appends to Nim's own `nimbase.h`; the C stays as Nim wrote
  it. The error flag the check after every call reads is a word, not a bool
  (`src/embedded/patched_excpt.nim`: a 2-byte load, not 3), and a zeroing of
  a size known when compiling goes to memset, where GCC drops the dead ones.
  A failed index, range or field check raises its Defect there without the
  values that failed (`fosIndexDefect` and its two siblings: "index out of
  bounds", not "index 7 not in 0 .. 2").
  A change to what Nim's output means on the ESP32 is a macro there, never a
  rewrite of the generated files, and `build_nim.sh` checks what it relies on.
- **The shell reads a cJSON object's field in one call** (`main/fos_json.h`):
  `fos_json_str` (the text or NULL), `fos_json_number` / `_object` / `_array`
  (the item or NULL), `fos_json_int`, `fos_json_bool` (1, 0, or -1 for
  neither), `fos_json_true`, `fos_json_number_in`, never
  `cJSON_GetObjectItem`, a `cJSON_Is...` and the value written out where it
  is read (6 bytes a place). A whole number is added with
  `fos_json_add_number`, which makes the double once for each width: the S3
  has no double FPU, and a conversion where the number is added is a call (10
  bytes a place). A place that needs the item for more than one answer (a
  null and an absent key told apart) keeps cJSON's calls. Off the firmware
  the helpers are the header's own, so a host test's list of files stays as
  it is; `tests/test_fos_json.c` holds each to the calls it stands for.
- A vendored e-paper driver's runs of constant sends, waits and busy waits
  are tables in its own source, read by `DEV_Sequence` on the Pi and the
  ESP32 alike (`frameos/src/drivers/waveshare/README.md` "Sequences";
  `frameos/tools/epd_sequences.py` writes them into a driver copied fresh
  from upstream). `test_epd_bus_traces.py` holds every driver the firmware
  links to the bus trace in `epd_bus_traces.json`, as written and as folded:
  a driver change that moves a panel's trace writes the file again and says
  why. Never turn a driver's statements into tables at the copy step (#1209
  was declined for that).
- The Nim in the image has one JSON parser, std/json's. The scene reader's
  strings and numbers are `frameos/utils/json_text.nim` (every index kept inside the text;
  `test_json_text.nim` holds them to what jsony read), and jsony is the Linux
  runtime's reader of `frame.json` alone: nothing the ESP32 links imports it
  (its untyped pieces were 5.7 KB, its typed parse 27).
- **pixie inflates through the ROM on the ESP32** (`pixie/inflatestream.nim`
  "The ROM's inflater": tinfl, miniz 1.15's, behind the module's own calls,
  whose own machinery the firmware does not link). `-d:pixieRomInflater`
  builds that path on a host over `pixie/tests/tinfl`, and `make test-pixie`
  and `make fuzz-pixie` run what reads through the inflater both ways
  (`<test>@rom`): a new test or fuzzer of it joins their `rom_inflater`
  lists. tinfl writes up to three bytes past the room it is given and can
  write zeros for ever on a stream no deflater makes
  (`tests/test_inflate_rom.nim`): a new caller of it leaves the spill room
  and refuses the stall as `romInflateStream` does.
- **A failure in the firmware's Nim is one call**, never a
  `raise newException(...)` written out where it happens (about 30 bytes a
  site): `failPixie` in pixie, `failValue` / `failIo`
  (`frameos/utils/failing.nim`), `failJs` (burrito.nim). A new kind raised
  in many places gets a proc like them (`noinline, noreturn`);
  `test_esp32_fail_calls.py` reads the firmware's modules for the four.
- **A JSON field in the firmware's Nim is one call, and a proc that holds
  strings, seqs or refs has one way out** (docs/esp32-image-size.md
  "app_runtime, written shorter"): `frameos/utils/json_fields.nim` reads a
  field (`strAt`, `intAt`, `flagAt`, `numAt`; `node{"k"}.getStr()` written
  out is 60 to 80 bytes) and writes one (`put`, and `objectOf({...})` for
  `%*{...}`, about 55 bytes a field). A `return` is every such local let go
  again where it stands, so a native sets `result` in its branches. A
  native's env (`JsAppEvalEnv`) is a pointer that `currentEnv` keeps alive:
  never keep one past the call.
- **A failure that names sizes hands them over as numbers**:
  `failPixie(msg, numbers, name)` (pixie's `common.nim`: each `#` of the
  message is the next number, each `@` the name), never a message joined
  with `$` and `&` where it is raised (150 to 480 bytes a site). A decode
  over its memory budget is `failOverDecodeBudget`, and a reader's
  `failInvalid` is a proc, never a template: its prefix stands once.
- **A log line of the firmware's shell is one call**,
  `fos_log_event(event, fields, ...)` (`main/fos_json_guard.h`), which writes
  `{"event":...,"source":"esp32"` and the closing brace: never a buffer and a
  `snprintf` of the whole line where it is logged (28 bytes of text a line).
- **The POSIX TZ rule an ESP32 hands newlib is C**
  (`frameos/src/lib/fos_tz_rule.c`; `lib/tz.nim` `posixTzRule` finds the
  zone's change in force and the two after it, and is its Nim side, in the
  firmware's build and the tests' alone: `hasPosixRule`). What a zone's
  changes give is changed there, with a case in `test_tz_slice.nim`.
  It writes the date chrono's `calendar` gives a time, with arithmetic of its
  own (the image links none of chrono's calendar now: nothing in the
  firmware's Nim should start to). A rule ends at 63 characters, and what
  has none (an offset or a time out of range) is the empty rule, never a
  raise. The names and numbers are what a plane sent, so it has a fuzzer,
  `lib/tests/fuzz_fos_tz_rule.c` (the rule and every name in an allocation
  of exactly its size, every rule held to POSIX's form), which the backend
  suite builds under AddressSanitizer and UBSan and runs for seconds
  (`test_fos_tz_rule_fuzz.py`): run it for longer by hand after a change.
- newlib's formatter, scanner and `strtod` are not in the image: the
  `printf` family is `fos_printf.c` (doubles through QuickJS's `js_dtoa`),
  `strtod` is `fos_strtod.c` (QuickJS's `js_atod`,
  `tests/test_fos_strtod.c`) and `sscanf` /
  `siscanf` are `fos_sscanf.c`, all `--wrap`s, the first and the last byte for byte newlib's
  (`test_fos_printf.c`, `test_fos_sscanf.c`; newlib under QEMU is the
  oracle, doc "Tools for the next pass"). A new conversion goes in them and
  their tests. The shell's C calls ROM and IRAM through flash veneers
  (`main/fos_veneers.h`): a file with `IRAM_ATTR` code stays out of it
  (`test_esp32_veneers.py`); what the compiler writes there by itself
  (`memset`, a 64-bit division, soft-float) goes through the Nim runtime's
  islands (`tools/veneer_calls.py --rename`). ESP-IDF's archives and libm call ROM and IRAM through
  veneer island d (`tools/veneer_calls.py --idf`), but for every object the
  build's own `sections.ld` puts any code of outside flash.
- **Two sets of libraries reach the S3's link built elsewhere with DWARF 5
  debug info** (the toolchain's newlib, ESP-IDF's Wi-Fi libraries), which
  marks their code as not to be moved: the linker left every call it made
  short six bytes long. The link takes copies `tools/relax_prebuilt.py`
  unmarked (`fos_relaxed/`, newlib's beside libm's veneered copy), an object
  only where a compiler wrote it, it has no exception tables and every
  instruction that holds a distance has a relocation. Its lines in the build
  log say how many objects it changed and why it left the others: read them
  after a new toolchain or ESP-IDF. Our own C is compiled with ESP-IDF's
  `-gdwarf-4`, which leaves no such mark: never plain `-g` on Xtensa.
- On the S3, libm's `pow`, `sqrt`, `log` and fifteen more are linked to the
  functions under newlib's errno wrappers (`FOS_LIBM_NAMES` in the project's
  CMakeLists.txt): code that calls one never reads errno for it. Whether a
  name and its function are still the same numbers is asked of newlib itself
  (`main/tests/libm_names.c`, in the firmware job's QEMU leg), and a name
  added to the list is added to that program (`test_esp32_libm_names.py`).

## What a waiting ESP32 draws: `docs/idle-power.md`

- An ESP32-S3 waits at 80 MHz and runs at `cpu_mode`'s clock: ESP-IDF's power
  management moves between the two (`main/fos_cpu.c`), so code never asks for
  the clock before it works. An RGB LCD keeps one clock, and 80 is the floor
  because below it the APB clock moves: what runs off that (PWM, I2S at the
  register layer, DMA from PSRAM) would need a lock first.
- A chip that only works now and then is powered down between (the ES7210
  microphone ADC, ~19 mA when left on), and whatever is on in a deep sleep is
  in that doc's table: a new one goes in it, with its datasheet's number. The
  radio rests on the cell (`fos_wake_radio_rests`), never on USB.

## One scene at a time on the ESP32: `embedded/esp32/README.md` "Scene storage"

- The firmware keeps one file per scene (`main/fos_scene_store.c`, pure, host
  test `test_fos_scene_store.c`), and a scene can be read, added, replaced or
  removed alone over USB (`usb_api scene-*`), HTTP (`/api/frames/<id>/scenes`)
  and from a control plane. `scene-list` / `GET .../scenes` / `hardware.storage`
  / `embedded.storage` report what the partition holds (`stateUsedBytes` of
  `stateTotalBytes`, `scenesBytes`, each scene's footprint in `sceneBytes`,
  all in SPIFFS's page units: `fos_spiffs_footprint.c`), and each scene's `bytes`.
- A changed scene goes to a NEW slot and the index is switched: the render
  task's copy (`s_slots`) stays valid until it re-reads the index and sweeps.
  A reader that is not the render task reads the index on flash under the store
  lock. Never overwrite a slot in place, never unlink one from another task.
  The one exception: a removal on a `/state` too full for the index's two
  copies empties the removed scene's file first (`fos_scene_store_apply`,
  where that file is at least both copies' size), or a full board could
  never remove a scene; a load of it meanwhile fails as a missing slot does.
  A whole payload is split by the same `fos_scene_store_apply` (`replace_all`),
  so what the index keeps of a scene (`isLayout`, the `default` mark) is decided
  in one place, `make_entry`.
- Both planes send only what changed when they can, and always fall back to
  the whole list: the cloud's `scenes_patch` (the hub decides at send time from
  the row's `scene_hashes`, `lib/scenes-patch.ts`; the queue row stays
  `set_scenes`), a backend's `/embedded/scenes?patch=1` (what it last served
  per frame, in Redis). A device refuses a patch that is not against the set it
  holds (`base_mismatch`), and the plane sends the whole list.
- One cloud message to an ESP32 is 512 KiB at most (`FOS_CLOUD_WS_MAX_MSG`,
  `esp32MaxMessageBytes`); a set is not. A `set_scenes` row whose message
  would be over it goes out in parts (`nextScenesPart` in
  `lib/scenes-patch.ts`, the hub's `scenesPartMessage`; docs/cloud-frames.md
  "A set in parts"): patches of about 256 KiB, each against a checksum of its
  own that the part before left, sent on that part's `scene_ack` (the
  firmware moves the checksum a patch must name when the set is live, not at
  the ack), a `set_scenes` of the scenes that fit first when the frame's set
  is not known. The row is acked once, at the last part, which alone has the
  row's id, checksum, `scene_id` and `state`; the scene on the panel stays
  until then. No firmware side: a change to how the board checks
  `base_checksum` or acks a patch is a change to this. A backend has no such
  cap: the board reads its answer straight into the store.
- "Push & activate" and "Install & activate" are ONE push of that scene: the
  SPA reads back only the assignments that own it (`only` in
  `cloudFrameScenesSave.ts`) and posts `scene_id` + `state` with the list (the
  queued `set_scenes` carries them, never a second command); on a backend the
  switch rides the queue behind a forced pull that still asks for a patch. The
  device writes a change that activates its scene unpaced (`s_store_urgent`).
- **A set is as big as `/state` has room for, in up to 256 scenes** (512 slot
  files, so a change to every scene fits beside the set; the README's "How
  big a set may be"; 128 and 256 on firmware 2026.11.12 to 2026.11.16, 32
  before). What is HELD in memory stays 512 KB
  (`SCENES_HELD_MAX_BYTES`: a producer's whole payload, a backend answer in
  blocks); a backend answer over it, or one there was no block for, is read
  straight into slot files no index names (`fos_scene_pieces_read_to`, the
  store's `stage` calls, what the index keeps read off the bytes by
  `fos_scene_meta.c`) and committed as one change on the render task. A new
  way to bring a set in goes through the staging or the one-scene calls,
  never a bigger block. One staging at a time; a staged file is no sweep's
  and no put's. The planes know the slots and the scenes by the firmware a
  board runs (one table each: the backend's `ESP32_SCENE_STORE_TIERS`, the
  cloud's `esp32SceneStoreTiers`), and so does the browser flasher
  (`standaloneMaxScenes`, by the release it writes): change the header, add
  a tier to both tables and the flasher's, together. The scene list builds
  only the tiles near what it shows (`PieceTiles`): keep it that way, a
  set is many screenfuls.
- Flash is erased before it is written, and finding what to erase must not
  cost a walk of the partition per block: `fos_spiffs_gc.c` walks once, from
  where it stopped, and cleans the blocks at least half deleted before
  SPIFFS's own collector (which picks by erase age) gets the rest. Emptying files is a write a page too: the store task does
  it (`store_sweep_behind`), and every long hold of the store lock lets go
  between files or 16 KB pieces (`between`), because a render reads its scene
  file under that lock.
- **`/state` is LittleFS on a board flashed new and SPIFFS on the ones before
  it** (README "The state partition's file system"), and only
  `main/fos_state_fs.c` knows which: ask it for the room (`fos_state_fs_info`,
  `_has_free`), a file's cost and a wipe, never `esp_spiffs_*` or
  `esp_littlefs_*` (`test_esp32_state_fs.py`), and call `fos_state_fs_freed`
  after removing something big. There is no migration yet, so the SPIFFS
  rules here hold: a change is checked on both.
- A SPIFFS lookup by name (stat/open/remove/rename) is ~0.5 s on the 32 MB
  boards' 24 MB `/state`: the store lists the directory once to learn its slot
  files (never one lookup a slot: 256 of them were two minutes of a boot),
  writes slots straight to their names and the index as a kept copy then in
  place. Remove the index and slots ONLY through the store
  (`fos_scene_store_remove_index` / `_remove_slots`; a wipe calls
  `fos_scene_store_forget`), and never add a stat to a per-change path.

## An update never writes over a scene the owner changed

- A backend's installed scene is a copy, and an update replaces it whole. So
  nothing takes an update along unasked (the deploy drawer's ticks, both
  "Update all"s, the frame's own `updateAll`) for a scene whose `origin.edited`
  is true: those are only updated one by one, said in words. An install or an
  update writes false; no word is a copy from before it was kept, updated as it
  always was. The rule is `utils/sceneEdits.ts` and `app/utils/scene_edits.py`; frameLogic
  marks every edit of the form. **New code that changes an installed scene on
  the backend calls `mark_scene_edited`**; a new "update everything" asks
  `sceneEdited`. One-sided: a cloud edit is a version of its own or a fork.

## A push never takes away scenes the cloud does not hold: `docs/cloud-frames.md` "Scenes a push would remove"

- An ESP32's `set_scenes` replaces its whole set, and a frame that came from a
  backend or its own store holds scenes no push of the cloud carried. One
  module, `cloud/apps/auth-web/src/lib/own-scenes.ts`, says how many a push
  would remove: `assignScenesToFrame` refuses it (`frame_has_own_scenes`)
  until the owner's `replace_own_scenes`, and the hub asks again as it sends.
  A new way to send a list goes through `assignScenesToFrame`, a preview names
  what it adds (`add`), a change asked on the frame's own screen is never refused
  for them and goes beside them (`besideOwnScenes`, `panel-scenes.ts`), and the SPA posts through `postFrameScenes`, which
  asks. A frame's `scenes_get` answer is its set whole or an error, never an
  empty list for one it could not send (`fos_scene_store_stream`: a scene in
  memory at a time). A cloud frame has 250 scenes at most, fewer on an
  ESP32 whose firmware holds fewer (`maxScenesForFrame`; the SPA's, the flasher's and the MCP's numbers follow).

## Voice chat: `docs/voice-chat.md` is the contract

- Holding the voice key — the key whose long press the frame's event map
  binds to `voiceChat`: REFRESH on the reTerminal E1001/E1002/E1003 presets
  (PDM microphone; the E1004 has none), AI (the Action key) on the reTerminal Sticky (PDM
  microphone on the S3's USB pads), the crown (OK) on the Elecrow CrowPanel
  2.01" watch (PDM microphone), BOOT on the CrowPanel Advance 2.8" (PDM
  microphone behind the GPIO45 switch), KEY1 / BOOT / BOOT / BOOT / BOOT on
  the Waveshare PhotoPainter / 13.3E6 / ESP32-S3-RLCD-4.2 / Touch-AMOLED-1.75
  / Touch-AMOLED-2.06 (an
  ES7210 codec microphone, `fos_codec.c`, whose ES8311 speaker plays the
  buzzer's notes), AI on the ESP-Mosaico (its one ES8311's own ADC is the
  microphone when no ES7210 answers) — streams speech to the frame's control
  plane and runs one turn of the AI chat with the frame in context and only
  the frame-scoped voice tools (`list_scenes`, `activate_scene`,
  `set_scene_state`, `render_now`, `show_image` — a one-picture
  Unsplash/OpenAI preview scene, from the keys the frame already has —
  `create_scene` / `change_scene` — the scene AI as a sub-turn with the
  editor and catalog tools alone, `voice_scene_builder.py` /
  `voice-scene-builder.ts`, its scene rendered in the frame's memory and
  pushed as the preview — and `rotate_frame`), never the MCP tools: a
  frame's token is not the owner's. **Voice actions first**
  (docs/voice-chat.md "Voice actions"): the frame POSTs a screen digest
  before its audio (`frameos/voice_screen.nim`, `?screen=1&seq=99999`), the
  plane asks a small OpenAI model (`DECISION_MODEL`) one request of closed
  questions over it and the
  scene's custom events (`description` / `aliases` / `voice`), and a sure
  answer comes back as `events` the frame dispatches from the origin `voice`
  (`uiAction`, a custom event, `setCurrentScene`) with no chat turn; the chat
  gets the screen as `press` / `type_text` / `scene_action` otherwise.
  `voice_actions.py` and `voice-actions.ts` replay
  `docs/voice-action-fixtures.json` (regenerate with
  `frameos/tools/generate_voice_action_fixtures.py`, `--record` asks the model).
  The turns are ONE conversation per frame:
  every exchange is three chat rows (heard, a `log` row of the tools that
  ran, the reply) and the next turn gets the last six exchanges with their
  age and actions (`voice_history_for_model` / `voiceHistoryForModel`), so a
  follow-up has the scene the previous sentence built to refer to. **What the voice
  chat may do** is the owner's four switches per frame (change settings /
  use installed scenes / create new scenes / access photo albums — all four
  on by default, the third the home of `show_image`; the fourth gates
  `list_albums` and `show_album`, the voice turn's `photo_album_install`):
  plane-side policy, never a firmware key (backend `device_config`
  `voiceChangeSettings` / `voiceUseScenes` / `voiceCreateScenes` /
  `voiceUseAlbums`; cloud `frames.voice_permissions` via
  `POST …/voice/permissions`), enforced where the turn's tool list is built
  (`VOICE_TOOL_PERMISSIONS` / `voiceToolPermissions`), and the controls are
  drawn only on a frame with a microphone (`utils/voiceChat.ts`, the iOS
  app's `Microphone`: both lists pinned to the backend's presets by
  `test_microphone_presets.py`). The upload route, the
  caps, the prompt, the tool definitions and the progress words (what the
  panel says while a turn runs: the closing chunk answered as NDJSON for a
  frame that asks, docs/voice-chat.md "Progress on the panel") are the same
  on both planes
  (`backend/app/api/embedded_voice.py` + `app/utils/voice_chat.py`;
  `cloud/.../frames/[frameId]/voice/[sessionId]/route.ts` + `src/lib/ai/voice.ts`);
  the backend's test reads the cloud's `voice.ts` and the cloud's unit test
  reads the backend's `voice_chat.py`, so change both or neither. The words
  are the planes', never the firmware's: it draws the text it is sent.
- On the device the binding is read off the map by `fos_voice_binding.c`
  (cJSON, host-tested) and the hold run by `fos_voice_hold.c` (pure,
  host-tested) in the button task — `voiceChat` is the one emit the
  firmware carries out itself: the button task opens the microphone at the
  hold, and the dispatcher, which makes every other key's `longPress` at
  `longPressMs` while it is held, leaves a voice key's to its `up`
  (`event_loop.bound`); the session is `fos_voice.c`, the microphone
  `fos_mic.c`. A voice key's `up` carries `claimed: true`
  (`docs/events-contract.json` `gpio`): the dispatcher makes no `button` of it. `voice_chat` (the
  microphone switch) is an esp32-only contract setting.

## The accelerometer: `docs/accelerometer.md`

- The reTerminal Sticky's LSM6DS3TR-C, the AMOLED 1.75's and 2.06's QMI8658 and the
  ESP-Mosaico's BMI270 (found by its chip id, at either address, its 328-byte
  Bosch program loaded at start: `fos_bmi270_config.h`) are read by one task (`embedded/esp32/main/fos_imu.c`, the chip's axes turned into
  the panel's by `k_board_axes` or `set imu_axes`), and what the readings mean
  is `fos_motion.c` (pure, `tests/test_fos_motion.c`; it lives in
  `frameos/src/frameos/motion/` because the Android frame's driver compiles
  the same file, `panel_motion.nim`: never a port of it): gravity along the
  picture for `frameos.accelerometer()` (`app_runtime.accelerometerReader`),
  the input events `tilt`, `flick`, `shake`, `orientation` (device `motion`,
  their numbers the contract's `motion` block: never a threshold of a host's
  own), and the rotation auto-rotate follows. A new gesture is a contract
  event, a case in `fos_motion.c` and a test there, never a scene's polling.
- **Auto-rotate turns the picture live** (`fos_rotation.c`): every reader of
  the picture's orientation in the firmware asks `fos_rotation()`, never
  `config->rotate`, which is the frame's own rotation (reported, adopted,
  restarted on). The render task hands a new one to the runtime between
  renders (`frameos_nim_set_rotation`, `setRuntimeRotation`): a new canvas,
  packer, press map or input geometry that depends on the rotation reads it
  per render, never once at init. `auto_rotate` is an esp32-only contract
  setting on both planes.
- Gestures bind in both event maps like keys (`frameEventMap.ts`,
  `frameHasAccelerometer` in `utils/accelerometer.ts`; never a preset
  default: a frame-map rule takes the gesture from every scene). The store
  tag is `accelerometer` (`utils/sceneNeeds.ts`): it puts a scene first on a
  frame that has one and leaves it out nowhere, so every such scene plays by
  touch, keys or buttons too.

## The climate sensor: `docs/climate.md`

- The SHT40 of the reTerminals and the XIAO EE03 is `frameos.climate(correction)`
  and `app.frame.climate` (`climateReader` in `app_runtime.nim`, the ESP32's
  `fos_climate_latest`): Celsius and percent, `null` without a reading. What a
  correction does to the humidity is the prelude's rule, never a scene's. A
  scene shows a demo, and says so, only where `app.frame.climate` is not true,
  and says which reading is this frame's sensor and which is network weather.
  The store tag is `climate` (`utils/sceneNeeds.ts`): it puts a scene first on
  a frame that has the sensor and leaves it out nowhere.

## A scene's tones: `docs/tones.md`

- `frameos.tone()` (the chime), `tone(hz, ms)`, `tone([[hz, ms], ...])`
  sounds the frame's buzzer, the codec's speaker or the status LED. The
  runtime writes every call one way, "hz:ms,..." with 0 Hz a rest, held to a
  piezo's bounds (`frameos/tones.nim` `normalizeTones`), and hands it to the
  host's `toneSink`: the ESP32's `fos_buzzer_scene_tone` (which reads it
  again with the same bounds, `fos_tone.c`, host-tested), the wasm runtime's
  queue (`frameos_wasm_tones`: the browser preview plays it with Web Audio,
  `frameos/wasm/src/tones.ts`; a plane hands it to a board it renders for as
  `X-FrameOS-Tone`, once, the backend's kept pre-render and the cloud's
  `prerender_tones` included), and a Pi's mixer (`sound.nim` `playTone`, on
  the feedback output: docs/audio.md). A new host sets `toneSink`; a new limit changes `tones.nim`, `fos_tone.c` and both
  tests together.
- A scene's tone is not behind Tap and click sounds, and a deep sleep waits
  for it (`fos_buzzer_wait_quiet`). A reminder rings once and remembers it
  (the To-do sample, `docs/scene-guide.md` "Sounds and reminders").
- A JSX render that runs no `get()` (a tap's signals, the pointer) carries on
  the sleep the last whole `get()` asked for, and once that has run out the
  next render is a whole `get()` (`keepOwnSleep` in `app_runtime.nim`).

## Sound: `docs/audio.md` is the model

- A frame's sound is one model on every host: its outputs are a LIST
  (`{id, kind, name, present}`), each kind of sound (`feedback`: taps, keys,
  tones; `media`: a soundtrack, `frameos.audio`) goes to the output chosen
  for it or, when that is not there, the first present one in an order
  (`fos_sound_route` in `frameos/audio/fos_sound_rules.c`, the ONE place
  that rule lives: a new kind of output, Bluetooth included, is a case
  there and a row in the doc), and ONE volume and ONE mute that every sound
  obeys (`fos_volume.c`, the curve for every host). The settings are
  contract rows (`volume`, `muted` on both profiles, `sound_route` on
  Linux), set wherever the volume is; the outputs reach the planes as a
  hardware fact (`hardware.soundOutputs`, a backend's `frame.sound`), never
  as a setting. A change made at the frame says `sound:volume` /
  `sound:route`, which a backend adopts.
- The commands (`volumeUp`, `volumeDown`, `setVolume`, `toggleMute`) are
  device commands with no `scene` and no cloud origin: no scene may move the
  frame's volume (a scene sets its own share, `volume` 0 to 1), and a plane
  changes the settings instead. No preset's map binds them.
- On a Pi the runtime is the mixer (`audio/fos_audio_linux.c`: ALSA opened
  with dlopen, a thread an output in use, PCM from ffmpeg children; no
  `dmix`, no PulseAudio). A video's soundtrack is a second ffmpeg moved to
  the picture's clock after each take (`video/soundtrack.nim`, the rule
  `fos_av_look`): the picture's paths stay as they were. A new sound
  source plays through `startSound` (`sound.nim`); a new rule of timing or
  routing is C with a case in `tests/test_sound.nim`.
- `frameos.audio` (a sound with no picture) needs `sound` in the store
  (`utils/sceneNeeds.ts`, `scenes_use_ffmpeg`, an ESP32's store asks
  `without=sound`): keep the three alike, as `video`'s. `app.frame.sound`
  says the volume and where each kind goes, `app.frame.video` whether
  `frameos.video` plays at all: a scene asks them, never an error's words.
- The reTerminal Sticky's buzzer is an output for `media` (docs/audio.md
  "Playing on a buzzer"): the ESP32 player's second output, never a second
  player. Another board's is a column in `fos_board.c`, set once somebody
  has listened to it. Its sample interrupt runs while flash is written:
  nothing in it may call or read flash.

## Home Assistant: `docs/home-assistant.md`

- The self-hosted backend's Home Assistant link is `backend/app/ha/` (one task
  in the arq worker): every frame is an MQTT-discovered device with the SAME
  twelve entities (an image, sensors, a scene `select`, a display `switch`,
  refresh image / re-render / next / previous / restart / reboot `button`s;
  `discovery.py`). **Refresh is not render**: "Refresh image" is the image
  route's pull of what the panel shows (`current_frame_image` in
  `app/api/frames.py`, shared with `GET …/image`), "Re-render" the `render`
  event; one button for both advanced a random-photo scene (#661). The image
  topic gets `fit_image`'s copy (≤1280 px, under 1 MB), never the panel PNG.
  **A scene's settings are the Scene sensor's attributes (the `fields`
  topic), never entities**: one per field of every scene of every frame was
  tried and reverted the day it merged (2026-11-04, thousands of entities).
  What Home Assistant sets comes back over the frame's `set/*`, `press` and
  `command` topics (`commands.py`) and goes through `dispatch_frame_event` in
  `app/api/frames.py`, the frame event route's own dispatcher, so every
  frame kind takes it the way it takes an editor click. A new verb is a
  contract event sent through that function, never a new send path; the
  `command` topic's allow-list is the contract's `http:write` column, and
  parameters travel with the scene (`{"scene", "state"}`) or as
  `setSceneState`. Cloud-only by omission: FrameOS Cloud has no Home
  Assistant link.

## Deploy progress: the contract is `docs/deploy-progress-contract.json`

- Every deploy, update, restart and reboot of a frame, on every frame type and
  on both control planes, keeps ONE record on the frame row
  (`deploy_progress`): its kind, its stage, `at`. The workspace draws the bar
  from it (`frameDeployProgress` in `frontend/src/decorators/frame.tsx`) in
  place of "last seen", and the deploy tile spins on it. `docs/deploy-progress.md`
  is the per-frame-type spec (which kind, which stage, which signal moves it);
  `docs/deploy-progress-fixtures.json` is the corpus the backend
  (`app/utils/deploy_progress.py`) and the cloud (`lib/deploy-progress.ts`)
  both replay.
- **Never decide "how far is this deploy" from `frame.status` or a log
  regex.** A new step is `advance(record, stage)` from the plane that does it;
  a new device signal is a contract `signals` entry plus the stages whose
  `on` table lists it. Edit the contract, run
  `python3 frameos/tools/generate_deploy_progress_contract.py` (the backend
  suite runs `--check`), add a fixture.
- Records move forward only and only on what their current stage lists — that
  is what keeps the old runtime's last `render:done`, or a late ack of an
  older push, from finishing a deploy. Nothing expires a record; readers
  compare `at` with the stage's `staleAfterSeconds`.
- A route starts the record BEFORE it enqueues the job (the worker's first
  step must find it) and fails it when the enqueue throws. On the cloud,
  `enqueueFrameCommand` starts it for `set_scenes`, `notify_update_available`,
  `reboot` and `restart_runtime`; the hub moves it.

## Required upgrade stops: `docs/upgrade-stops.json`

- A release that migrates something (a state partition, a state folder,
  backend rows) and is followed by one that drops the old reader is a
  **required stop**: declared in `docs/upgrade-stops.json` with the
  components that must stop there (`backend`, `linux`, `esp32`) and a
  reason owners read, then `python3 frameos/tools/generate_upgrade_stops.py`
  (the backend suite runs `--check`). Never removed. `docs/upgrade-stops.md`
  is the prose, `docs/upgrade-stops-fixtures.json` the corpus the Python,
  Nim and TypeScript ports replay.
- **Every place that picks a release reads it**, and a new one goes through
  the same functions: a Linux frame's own update (`upgrade.nim`
  `frameOSUpgradePath`), both planes' ESP32 OTA manifests (`firmware_release.py`
  `ota_release_for_device`, `firmware-release.ts` `otaReleaseForDevice`; the
  `downloadUrl` names the version; an ESP32 no plane holds asks the cloud's
  public manifest, the same function on the version the frame says it runs),
  a backend's full deploy to a Linux frame
  (refuses past a stop: `linux_deploy_upgrade_stop`), a USB update that
  keeps an ESP32's settings (refuses: `usbUpdateUpgradeStopProblem`), the
  backend's own
  database at `alembic upgrade` (`migrations/env.py`,
  `backend_version_history.py`: `version_history`, refuses to migrate past a
  `backend` stop). One update installs one step. What picks a release newer
  than itself merges the latest release's `upgrade-stops.json` asset into its
  own table. A frame's update status keeps `latest_version` as what an update
  installs (the planes read it so); `newest_version` and `upgrade_stops` say
  the rest.

## AI scene chat: change the prompt/linter, then run the evals

- The cloud AI (`cloud/apps/auth-web/src/lib/ai/`) builds and edits scenes on
  the frames workspace AND on the scene store (`SceneAiPanel`). Every delivered
  scene passes `scene-lint.ts` (catalog-aware structural lint) before reaching
  the editor. When you touch `prompts.ts`, the linter, the app catalog,
  `docs/scene-guide.md` or `docs/js-apps-and-code-nodes.md`, run the evals against real OpenAI and
  compare with the previous report: `pnpm --filter @frameos-cloud/auth-web
  ai:eval --compare evals/results/<prev>/report.json` (needs the dev server on
  :3000, the local DB filled by `scripts/import-store-scenes.mjs`, and
  `OPENAI_API_KEY`). See `cloud/apps/auth-web/evals/README.md`.
- The chat can see: `render_scene` renders the scene it holds with the
  server's wasm runtime (`scene-render.ts`, as `POST /api/scenes/render`) at
  the client's preview size (`renderSize` in the request) and returns the PNG
  inside the tool result. Renders never carry the account's service keys and
  spend the account's `scenes:render` budget.

## The AI chat is one thing on both planes: `docs/ai-chat.md`

- Every AI chat in the workspace (the frames home's AI box, the box at the
  top of a frame's page, the editors' chat drawer) is ONE agent loop with the SAME
  NDJSON events on both planes: the cloud's `src/lib/ai/loop.ts` and its port
  `backend/app/utils/ai_chat_agent.py`, read by one `chatLogic`. An event,
  rule or editor tool added on one plane is added on the other.
- On an ESP32 frame the render check and `render_scene` run the scene in that
  frame's memory (`esp32DeviceLimits`; `docs/device-limits-fixtures.json`
  pins the TS copy and the Python port), so a scene that would abort the
  device goes back to the model first. `docs/ai-chat.md` "Renders run in the
  frame's memory". The ceiling counts what a board's PSRAM holds, a scene's
  JavaScript included, and nothing a board keeps elsewhere: the scenes as
  sent (`frameos/preview_scenes.nim`, the preview's flash) and the system
  apps' arena (taken off in `esp32DeviceHeapBytes` and its ports). A new
  thing the wasm host keeps for itself goes outside the Nim heap.
- Its tools are its plane's MCP tools, run in-process with the chat request's
  own credential (`ai_chat_tools.py`, `mcp-tools.ts`), plus the editor tools.
  **The cloud's chat runs on OpenAI's models or Claude** (docs/ai-chat.md
  "Models and providers"; the backend's on OpenAI's alone): the models on
  offer are `frontend/src/utils/aiChatModels.ts`, every model call goes
  through `provider.ts` `streamModel`, and `anthropic.ts` translates at the
  edge. A turn's input only ever grows (Claude refuses an edited history).
  The shared chat keys are never `OPENAI_API_KEY`, and never fall back to it.
  A new MCP tool is automatically a chat tool; keep `EXCLUDED_MCP_TOOLS` in
  step on both planes. `patch_scene` / `edit_app_source` replay
  `docs/ai-scene-patch-fixtures.json` on both.

## Writing scenes: `docs/scene-guide.md` is what every author reads

- How a scene is written — its JSON, the node types and edges, fields and
  state, code nodes, JS apps and the `frameos` API, where an app keeps its
  values, SVG, layout, small devices, events — is `docs/scene-guide.md`. The
  scene AI and the app AI on both control planes read it in their prompts,
  and both MCP servers serve it as `scene_guide`. A rule a scene author must
  follow goes there, not into one prompt: each consumer adds only what is its
  own (its tool names, its output format).
- After editing it, run `python3 frameos/tools/generate_scene_guide.py`. It
  fills the events table from `docs/events-contract.json` and the JS API from
  `frontend/src/utils/appTypeDeclarations.ts`, and writes the backend and
  cloud copies (the backend suite runs `--check`); the cloud's AI context
  (`generate-ai-context.mjs`) reads its declarations from the guide. Then run
  the AI evals above. Keep it free of Nim: the cloud prompt is tested for that.
- **The JS API is described once: `docs/frameos-api.json`** (every `frameos`
  call, `app`, `app.frame` and the globals: arguments and result by kind and by
  TypeScript type, the permission, the hosts that have it, and `published:
  false` for the async API not public yet). A call added, changed or removed
  is a row there: run `python3 frameos/tools/generate_frameos_api.py` (writes
  `frontend/src/utils/frameosApi.gen.ts`, which `appTypeDeclarations.ts` puts
  together with the types it names, and refuses when `sceneAccess.ts` would
  not detect a permission a row gives; the backend suite runs `--check`), then
  the scene guide's generator. `test_frameos_api_table.nim` holds the
  runtime's own `frameos`, `app`, `app.frame`, context and globals to the
  table, so neither side can grow a call alone. Never declare a call by hand
  in a fourth place.

## Rendering on the server: `docs/server-rendering.md`

- An ESP32 with its own runtime can hand its scenes to its control plane
  (`render_mode: remote`; a backend's `device_config.renderMode`, "Render
  scenes" in Power). The plane renders in the wasm runtime, packs the panel
  bitmap (`pack_image_for_panel`, the cloud's port `panel-pack.ts`) and serves
  it at `GET …/embedded/render` with an ETag; the device sends its panel
  and gets a 304 when nothing changed. A C3 is always this.
- The plane is the memory (scene state, held events, the scene shown); in
  remote mode the firmware runs no scene work. What a board keeps in RAM
  beyond that (a UI's focus, keyboard and scrolls, the apps' `remember`
  values) goes out and back with every pull (`frameos_wasm_kept_state`,
  "Kept between pulls"; each pull is a new process) and is dropped at a
  sleep: a new per-process thing a scene relies on joins it. What its keys, touch, schedule
  and HTTP API would have handed its scene, `fos_events_dispatch` relays
  instead (`fos_render_relay.c`), and the next pull is a `POST` carrying it;
  the plane runs it through the one dispatcher in the same render
  (`frameos_wasm_device_input`, `relayed_input.nim`) and keeps the scene the
  render ended on. A new producer on the ESP32 goes through
  `fos_events_dispatch` and is relayed for free; never a second relay path.
  The scene still decides when it renders next: the plane answers every pull
  with `X-FrameOS-Next-Render` (its `nextSleep`, else its `refreshInterval`,
  held to 10 s on a backend and the plan's floor on the cloud) and the board
  wakes by it.
  On the cloud a frame set to remote is a cloud-rendered frame (quota +
  floor, `frameIsCloudRendered`). A sleeping frame's next picture is drawn
  before it wakes, with the scene's clock set to the wake (`nowMs`), and
  used once if nothing changed: keep that rule on both planes.
- The plane dithers to the palette the device's packer would
  (`activePalette(framePalette(stock))`: a photo's own palette, the frame's
  `palette`, the stock table); a change to that rule changes the backend's
  packer, `panel-pack.ts` and `embedded_main.nim` together.
- A board that says `X-FrameOS-Fosb: 2` gets FOSB version 2: deflated, and
  only the 64-byte blocks that changed since the picture its If-None-Match
  names (`fosb_v2` in `server_render.py`, the cloud's `fosb.ts`, pinned by
  `docs/fosb-fixtures.json`; the board checks the result by its sha256 and
  asks again whole). Every answer also says where a press on its picture is
  taken (`X-FrameOS-Press`, the runtime's `frameos_wasm_press_map`), and the
  board clicks from its touch task at once. And the runtime is told the
  board's panel (`set_frame`'s `pixelFormat` → `panel_shape.boardPanelFormat`):
  `app.frame.fast` / `paper` / `color` and the built-in scenes' look are the board's,
  never the plane's RGBX canvas. An ESP32 sets the same from its own panel at
  init, and nothing a scene asks of its panel reads a canvas: an event,
  init() and what runs after an await have none, and a 13.3" color e-paper
  on 8 MB draws in RGB565 like an LCD.
- The battery popover's offer reads `renderSceneMs` from the metrics
  (`serverRenderForecast` in `utils/batteryForecast.ts`).
- A board rendered on the server is sent nothing a scene holds ("Nothing
  to keep on the board"): one empty scene for its scenes (`docs/server-rendered-board-scene.json`),
  no account keys, verbs without their state or payload, decided when it is
  sent (the hub's `messageForServerRenderedBoard`, the backend's
  `frame_command_wire`). A new way to put scene content on a board checks
  `planeKeepsSceneState` / `is_thin_client_frame` first.

## HDMI panels by name: `docs/hdmi-panels.md`

- A device `hdmi.<maker>_<inches>_<size>` is the `framebuffer` device (the
  frameBuffer driver) with two facts more: the timings a Pi's firmware has to
  be told, and its glass (round or not). Ask `isHdmiDevice`, never
  `device == "framebuffer"`. A new panel is a row in `hdmi_panels.nim`, the
  backend's `HDMI_PANELS` and the SPA's `hdmiPanels.ts`
  (`test_hdmi_panels.py` holds the three together; then `list_devices.py
  --cloud-ts`).
- The timings stand in config.txt between two marks. Setup writes and removes
  that block for every device (`setupHdmiPanel`) and never touches timings
  written by hand.

## The USB disk: `docs/usb-disk.md`

- `USB_DISK` is a panel with no glass: an ESP32-S3 that is a USB stick for a
  display that shows a stick's pictures (the Samsung EMDX), each picture a new
  stick of one file put in by a replug in software
  (`components/frameos_display/usb_disk_panel.c` on TinyUSB, the S3's alone;
  the volume `usb_disk_volume.c` is pure, `main/tests/test_fos_usb_disk.c`,
  run by `test_esp32_usb_disk.py`). Devices `usb.disk` (generic) and the
  EM32DX's `samsung.em32dx_usb` (native) and `samsung.em32dx_usb_thin`
  (always remote, `USB_DISK_THIN_DEVICES`), and the same two over the network
  (`samsung.em32dx_net`, `samsung.em32dx_net_thin`, `USB_DISK_NETWORK_DEVICES`),
  beside the over-LAN driver.
- **One buffer**: the canvas is the panel buffer, served as a BMP computed a
  sector at a time; never the LCD rule's copies. Its size is the frame's,
  upright (`fos_rotation()` is 0: the display turns a portrait picture),
  halved on a board it does not fit (`fos_usb_volume_fit`), and a USB disk has
  no ESP32 memory model on any plane (`frame_render_device` and its ports
  return none).
- **A thin client gets the plane's PNG** (`X-FrameOS-Picture: png`, both
  planes: backend `scene_png_for_board`, cloud `usb-disk-picture.ts`):
  lossless, made smaller only to fit the board's `X-FrameOS-Picture-Max`, never
  turned or dithered. The board holds no buffer and sends no snapshot, so each
  plane keeps what it served as the frame's image.
- **A USB disk board runs on its display's power**, so it is gone whenever
  the display sleeps, and nothing says when it wakes: not connected, the
  frames list calls it asleep with its display for a week, then stale
  (`frameRunsOnDisplayPower`, read off the panel the board reports; the phone
  apps' `FrameStatus`; `docs/frame-status-fixtures.json`).
- Folder, file name and replug are settings on both planes and the console
  (contract `usb_folder`, `usb_file`, `usb_replug_ms`, `usb_width`,
  `usb_height`; a backend's `usbFolder` / `usbFile` / `usbReplugMs`, where
  empty is the device's folder and `/` the root), checked by the same name
  rules as the firmware's (`usb_disk_name_ok`, `usb_disk_pattern_ok`).
- **The display on the network** (`docs/usb-disk.md` of that name): told an
  EMDX's address and PIN (`emdx_host`, `emdx_pin`), a USB disk board reads it
  over MDC (`main/fos_emdx.c`, on a task of its own; the bytes are the pure
  `main/fos_mdc.c`, host-tested) for its battery (into the metrics as
  `batterySource: "display"`) and sets its network standby (`emdx_standby`,
  `off` on every EMDX device: the display powers the board only while it is
  awake). With `picture_via` `network` (`samsung.em32dx_net`,
  `samsung.em32dx_net_thin`) the picture goes over the network, served out of
  the stick's volume (`fos_usb_volume_file`), and no stick is put in: the
  panel's `sink`. The MDC bytes are also the backend's
  (`app/utils/samsung_mdc.py`, a virtual frame on an EMDX): change both,
  `test_esp32_mdc.py` holds them together. The board checks no certificate on
  that link alone (the display's own, `test_esp32_tls_dates.py`), and the PIN
  is never logged or reported (the hub's log redacts `emdx_pin`).
- **The cloud offers the devices by name too**: its flasher tells the board
  `usbDiskDeviceSettings` (`utils/usbDiskDevices.ts`, pinned to the backend's
  tables) over the console and seeds the new frame with the same through the
  claim token's `settings` (`claimTokenSeedSettings`: those keys alone,
  checked at mint; a `render_mode` remote counts against the plan's
  cloud-rendered frames at enrollment). A new USB disk device is a row in
  both tables, never a cloud-only list.

## Scenes inside scenes: `docs/scene-rhythm.md`

- A scene drawn through a scene node (a split's panel) renders on its own
  `refreshInterval`; one that is not due puts back a copy of what it drew
  last time (`frameos/src/frameos/scene_rhythm.nim`, one module for the Pi,
  the ESP32 and the preview). Copies are capped at a quarter of free render
  memory (1 MiB at most on an ESP32); without one the panel runs again with
  `FrameScene.repainting` set, which is the hook for exact repaints (#555).
- On an LCD or HDMI a generated split wakes for its first panel, its own
  interval no floor; on e-paper and a deep sleeper the interval is the fastest
  it renders. A panel that is not due and that a canvas still holds is not
  touched at all (`rdKeep`, `rhythmCanvasGeneration`; a new writer into a kept
  canvas that is not a render bumps that count or calls `rhythmForgetCanvases`). A `render` from outside the scene (API, cloud,
  schedule, button, console, preview) redraws every panel: `event_loop.nim`
  on Linux and in the preview, `fos_events.c` on the ESP32. Keep the two
  rules alike.

## Layouts and `<Scene>`: `docs/scene-layouts.md`

- A layout is one JSX app (`settings.isLayout`, in no scene list) with a
  `<yield />` (`scenes.yield` in the events contract) where the wrapped scene
  goes. `sceneLayoutProblem` and `scene_layout_problem` are the rule, pinned by
  `docs/scene-layout-fixtures.json`; both planes refuse anything else on save. What wraps a scene is the install's,
  like its button map: `layout: {sceneId, state}` beside `eventMap`, on the
  backend's `frame.scenes` entry and the cloud's `layouts` assignment column.
- The host keeps one scene. `interpreter.runEvent` enters the layout on a render
  pass and for pointer events (`routePointer`, which also gives a split's panels
  and `<Scene>`s their taps, in their own coordinates); yield goes through
  `runSceneNodeRender`. The frame's next wake is `syncRefreshInterval`'s, never a
  host's. Anything added to a layout pass goes in `interpreter.nim`, not in a host.
  A field's keyboard in the scene a layout wraps is the frame's (`KeyboardDock`,
  docs/jsx-ui.md "The frame's keyboard"): docked under the layout, which is laid
  out above it, or on a desktop a window over every other whose presses go to
  the field's UI past the layout (`keysTake`), so the focus and the windows stay.
  Its UI lays it out (`layoutUiDocked`), the interpreter draws it last and
  forgets the canvas when it comes, goes or moves.
  A scene asks its layout for the whole panel (a reader) with a public boolean
  field of `role: "fullScreen"`, else `settings.fullScreen` (`full_screen.nim`,
  `utils/fullScreen.ts`, doc section "Full screen"); the interpreter reads it
  each render pass where it reads `typing`, the layout hears
  `app.frame.fullScreen` and decides (a bare `<yield />`). Never a host's.
- **A layout may draw a home of its own in the scene list's place** (no
  `<yield />` over `system/sceneSwitcher`; doc section "A home of its own",
  `standsIn` in `interpreter.nim`): the keys and `back` are then the
  runtime's rule there, never a layout's or a host's code, and it stays until
  something is picked. The sample is `Contents`.
- `<Scene id>` and `<yield />` are holes in the canvas wherever they can be
  (`seekHoles` in `ui/layout.nim`, `holesOf` in `app_runtime.nim`; a slot with
  `hole` set): `renderListAround` draws the chrome, each scene goes through
  `runSceneNodeRender` into a view of the canvas, and a pass the UI has nothing
  to do in never enters it (`renderChrome`, `rhythmVisitChrome`, its own
  `chromeDueAt`). One that cannot be a hole (opacity, something painted over it,
  a scroller) is a picture in the UI's display list (`ukImage` +
  `fillSceneImages`), its picture under the panel copy budget
  (`SceneRhythm.embedImage`). A scene's `<Scene>` children live in `sceneNodes`
  under negative keys. Off the ESP32 an `on*` handler on a `<Scene>` is the layout's
  (`uiSceneHandler`, run from `routePointer` when the event reaches that scene),
  never a prop that makes a copy.
  A rectangle of the panel keeps its own damage record in `svg_frames.nim`
  (`takePanelRegion`): a new way to write a rectangle's pixels without a render
  of it takes that record too, or hands the rectangle the record of the buffer
  it copied from (`restorePanelRegion`, a window that is not due). A pass that
  leaves a UI's chrome around its holes as it is keeps each buffer's record of
  it (`keepPanelChrome`), one that brings it from another buffer takes that
  buffer's (`restorePanelChrome`): a new way to keep or bring the chrome across
  does the same, or the next drag of a window draws the chrome whole.
- **Windows** (`docs/scene-layouts.md` "Windows"; the `Windows 98`, `Tiling`,
  `macOS`, `BeOS`, `Classic Mac`, `NeXTSTEP`, `OS/2 Warp`, `Omarchy` and `Commander` samples): on a Pi, an ESP32 and in the browser when the
  page turns it on (`frameos_wasm_set_windowed`; the windowed
  `single_scene_host` is every host's), a layout can run the
  frame's scenes side by side. The runtime adds three things and no
  window manager: `app.frame.scenes` / `sceneId` (each scene with its own
  `settings.windowSize`, which a new window opens at: the ESP32's scene index
  carries it, so keep the three hosts' listings alike), a layout's bare `<Scene id>`
  resolving to the host's own instance (`hostSceneFor`; one with props stays a
  copy), and one layout instance carried across switches and put on at the
  switch (`parkLayoutOf`, `wearLayout`; `carryLayoutState` across a push or
  reload); the focus is the frame's current scene. The built-in scenes are
  windows too: a host that runs scenes side by side keeps one the focus leaves
  (`builtInScenesStay`, `away`), one rule for every host
  (`single_scene_host.nim`). UI drawn over a
  scene takes the pointer there, its tap included (`uiOverScene`,
  `UiRegion.scene`), and windows pace the frame (`windowsOf` in
  scene_rhythm.nim). Windows, positions and z-order are the layout's own state;
  a window's drag under way is a signal of the desktop's (`dragging`), read by
  its `Placed` (what it holds a `memo()`), so a press and its moves run no
  `get()`, and the window's place goes into the state when it is let go.
  A new window opens at the size `ownSize` gives it (the scene's own, else
  800x480: a desktop has no "Window size" of its own any more) where `freeSpot`
  puts it (bare desktop first, then the least overlap), and a desktop of
  another size (a new render scale, a resize) puts every window at the same
  share of it (`refit`), each the same text in
  all seven desktops of windows, and a list of scenes
  goes by category through `grouped` (the `category` name on each
  `app.frame.scenes` entry, the groups by name, Other last) and draws a scene's own icon through
  `ownIcon`, each the same text in all eight with a list: change any of them in
  every copy
  (`test_windowed_desktops.nim` checks they match, the scene switcher's
  app.tsx among them).
  The four with icons on the desktop (Windows 98, BeOS, Classic Mac, OS/2
  Warp) pick them with a rectangle and drag them about their grid with one
  set of functions, the same text in the four (`arranged` to `Band`; each
  icon's cell kept in the private disk field `iconSpots`): a desktop says
  only where its cells are (docs/scene-layouts.md "Windows", "Icons").
  Where memory is short only so many run at once (`app_runtime.windowLimit`, by
  the PSRAM the panel leaves (`memory.sceneMemoryBytes`): 2 on an 8 MB ESP32,
  1 on the 13.3" E1004, 4 on 16 MB, `app.frame.windows`): the layouts close the one
  that had the focus longest ago and the host holds to it whatever a layout
  does (`makeRoom`, `trimWindows`); an ESP32 without a desktop keeps one scene
  as before (`keepsInWindow`). The wheel stays off the ESP32
  (`when not defined(frameosEmbedded)`); the rest of it is in the firmware,
  about 22 KB of flash on the S3 (2026-11-15).

## JSX from JS apps: `docs/jsx-ui.md`

- A `.tsx` app's `get()` may return JSX as its image. `js_runtime/jsx.nim`
  reads the tree straight off the JS objects into pixie's `SvgNode`s (no
  JSON, no markup); an `<svg>` is drawn as it is, anything else is a UI that
  `ui/layout.nim` lays out (block, flex, grid, absolute: where the boxes go
  is C for every host, `ui/fos_layout.c`, which reads the nodes where they
  lie, so the head of `UiNodeObj` is `fos_ui_node_t` field for field, and a
  rule of sizes and places is a case there; Tailwind classes read
  by `ui/fos_style.c`, whose Nim side is `ui/tailwind.nim`) and **emits as a
  display list** (`ui/display_list.nim`, docs/jsx-ui.md "The display list":
  boxes, glyph runs, pictures, an app's `<svg>` as pixie parses it, between
  groups that clip and move them; greenfield 4.4). There is one rasterizer:
  never paint a UI some other way, or it loses the damage repaint and the
  background waiver (`utils/svg_frames.nim`). **Damage is the items'
  identity**: what did not change is the same item object (a box taken back,
  a text set as before, a paint of the same values: `Owned`), so a new item
  kind or a new way to emit one takes back the last emit's item where it
  says the same, or every frame repaints it; an item changed in place (a
  picture a filler gives, a layer's pictures) moves its version on
  (`setPicture`, `layerVersion`). An absolute box that only moved is
  emitted where it was, in a group that moves it (`mover`), and its pixels
  move (`groupMove`): a new reader of where an item is reads it through its
  groups (`place`, `slots`), never the item's own x and y. **A frame is
  the whole render of its list, pixel for pixel**, and
  `frameos/tools/damage_fuzz.sh` holds that over random sequences of trees
  in every canvas format (docs/jsx-ui.md "A repaint is held to the whole
  render"; a few seconds of it are `test_damage_repaint.nim`): run it for
  long after a change to the compare, the moves, the layers or what the
  layout takes back of its last pass, and give a rule it finds wrong a
  sequence in that test. A loop in `display_list.nim` reads a list's item
  through `{.cursor.}` and a text's glyphs or a layer's pictures through
  `lying`, unless its body can change the list: a `let item = list.items[i]`
  keeps a count and `for g in item.glyphs` walks a copy of the run, bytes
  and heap calls at every draw (docs/esp32-image-size.md "The display list
  reads its items where they lie"). pixie's SVG input
  is the `SvgNode` tree, markup included (`parseSvgNodes`), for an `<svg>` an
  app draws.
- **Text is glyph paths, drawn from pixie's glyph cache** (`docs/jsx-ui.md`
  "The glyph cache", `pixie/paths.nim`): a glyph is kept as its coverage at
  its size and quarter pixel, four bits a pixel, and nothing of its outline
  stays in memory (no per-glyph path tables, no outline cache on the
  typeface). A new way to draw text goes through `fillText` or `glyphPath`,
  never a run's outline made per render; the cache stays the render
  thread's (`{.threadvar.}`), budgeted (on an ESP32 a 32nd of what the panel
  leaves the scenes, 64 to 128 KB, with a pass per render so a render over
  the budget keeps what fits) and emptied with the coverage cache when render
  memory is short. The built-in face is an
  indexed font read where it lies (`assets/compiled/fonts/Ubuntu-Regular.fosf`,
  pixie's `fontformats/indexedfont.nim`): after `generate_embedded_font.py`
  run `tools/generate_indexed_font.py` (its `--check` is in the backend
  suite), and never inflate a face whole into RAM on a device again.
  **The SD card's fonts are TrueType files read where they lie**
  (`docs/esp32-fonts.md`, pixie's `fontformats/filefont.nim`, `fileTypeface`
  in `utils/font.nim`): a face open is a few hundred bytes, its bytes come a
  512-byte page at a time through the render thread's page cache and its
  three memo tables (`fileFontPages`, `fontPageSlots`), the file is closed
  after each render (`releaseFontFiles`), and they read, set and draw as
  pixie's whole parse does (`test_file_font.nim` runs every shipped font):
  change a rule in `opentype.nim` and in `filefont.nim` together. What is not
  TrueType outlines is converted off the frame (`tools/font_for_card.py`),
  never parsed on it. The card's colour emoji font (CBDT) is read the same
  way, a glyph's PNG decoded when drawn and kept at its drawn size in
  pixie's colour glyph cache (`colorGlyphCacheBudget`), never the decode
  or the font. The glyph budget grows with the board's PSRAM
  (`glyphCacheBudgetBytes`: 128 KB on 8 MB, 512 KB on 16, 1 MB on 32).
  A frame gets more fonts by itself in the Fonts sample's "Get fonts"
  (docs/esp32-fonts.md): `repo/fonts/catalog.txt`, made by
  `frameos/tools/generate_font_catalog.py` (every file checked there, never
  converted on a frame), downloaded straight from where the files are in
  ranges by the scene's own JS, no firmware for it and no plane in the way.
- Handlers (`onClick`, …) and `hover:` / `active:` classes: the reader keeps
  the handler functions in the app's interpreter, by component, the layout hands
  back the regions, and `ui/events.nim` hit-tests the scene's pointer events
  in `runEventInner` (every host) and dispatches `render` when something
  changed. A new handler is a `UiEvent` and a reader attribute, never a
  `case event` in a host.
- **What an event does to a UI is C: `ui/fos_ui_events.c`**, one file for
  every host (docs/jsx-ui.md "Events", "Where a rule lives"; greenfield step
  5.5): captures, drags and the glide after them (`ui/fos_ui_glide.h`), the
  keyboard on the screen, a field's caret and selection, the keys' walk,
  the timers. A rule of the pointer or the keys is a case there, never in
  `ui/events.nim`, which is its Nim side: the UIs there are, an event's JSON
  read once into `fos_ui_event_t`, a field's text, a handler's payload and
  the call (`fos_ui_host.h`). The C reads a UI's regions and input where
  they lie, so `UiRegion`, `UiInput` and the head of `UiTargetObj` are the
  header's structs field for field: change a field in both, and the
  module's `sameInC` refuses a build where they differ. A number is a
  double where the Nim it replaced worked in one (a literal with no `f`, a
  point as the event had it): it was held to that module bit for bit, so
  leave those as they are. A changed rule gets its test in
  `ui/tests/test_ui_keys.nim` or `js_runtime/tests/test_jsx_events.nim`.
- **Keys** (`docs/jsx-ui.md` "Keys"): Tab / Shift+Tab ring every element
  there is to press (one stop per element), Enter presses it, Escape lets
  go; a frame's buttons are those keys by role (a press once, the moment the
  key is up; a long press the event map's). The scene's own code hears a key
  first and keeps it with an event node or an `onEvent` that returns true
  (the desktops' Alt+Tab, the Commander's Tab). The scene's UI and its
  layout's are ONE walk with one ring (`interpreter.keysPlanned` / `keysTo`,
  `ui_events.uiKeys`), decided once at the top of `runEvent`; a built-in
  scene keeps its own (the switcher's highlight). A new way to reach an
  element is a stop in the walk (`fos_ui_keys` in `ui/fos_ui_events.c`),
  never a second ring.
- **A desktop's look** (`docs/jsx-ui.md` "Themes"): an element with
  `look="button"` (a role of the layout's `theme`) is dressed by
  `ui/theme.nim`'s `role`, as the Nim UIs are; one without keeps its classes.
  Never theme on `role`, which is ARIA's and the app's. `app.frame.theme` is
  the theme itself. The **Theme roles** sample draws every role, and
  `test_theme_roles_scene.nim` (`FRAMEOS_THEME_SHOTS=<dir>`) renders it
  under each desktop sample's looks.
- **Render scale** (`render_scale.nim`, `docs/jsx-ui.md` "Scale"): a .tsx /
  .jsx app is told its canvas is the panel divided by the scale, its UI is
  laid out at that size, and pixie stretches the root to the full target as
  vectors. The scale is a `role: "renderScale"` field's state, else the
  scene's `settings.renderScale`, else the frame's `render_scale` (0 =
  automatic, a WHOLE number by the panel's density: ppi over 130, rounded,
  at least 2 on a panel of 12" or more (a poster, read from across a room),
  never leaving a layout under 576 px; the size from the driver's name
  `EPD_10in3` or `NamedPanelInches`, an ESP32's display and a plane's render
  passing theirs; an Android frame by Android's own display density, from its
  app; HDMI by the room it leaves, 1080 px; unknown 1: 2 on the
  E1003, the 13.3" E1004 and on 4K. The SPA's copy is `utils/renderScale.ts`, both pinned by
  `docs/render-scale-fixtures.json`). It is the ONE setting that sizes
  every scene: the built-in scenes are sized for a 480 px panel and laid out
  at it, render/text, a split's gaps and margins and data/qr's pixels are
  multiplied by it (`nodeRenderScale`), and a scene's UI never zooms itself
  up with the canvas (a picture that fills it may). Never scale by
  rasterizing small and stretching: pass the smaller size to the layout and
  the full one to pixie.
- **A panel's speed is not its material.** `app.frame.fast`
  (`panel_shape.panelIsFast`, `UiInput.slow`) decides when and how often to
  draw: presses, a drag taken whole, animation, `<img>` in the render, a
  split's interval, the built-in scenes' taps. `paper` (`panelIsPaper`) and
  `color` decide how it looks. Fast is paper's opposite on every panel but
  a few: the Waveshare ESP32-S3-RLCD-4.2's 1-bit reflective LCD is fast and
  paper, and so is the Sticky's e-paper on a waveform that animates (Pulse,
  Grey partial in its temperatures) (`boardPanelFast`, from the firmware's
  `fos_display_animates` at every render or a plane's `set_frame` panel
  name), so never key a speed decision on paper. In the firmware,
  `fos_display_fast` is the glass's speed (every LCD, that one too, Pulse),
  `fos_display_animates` what scenes are told and paced by, and
  `fos_display_is_lcd` the RGB/QSPI frame buffers.
- **Every app keeps the tree it rendered** (`docs/jsx-ui.md` "Components
  and their state"; `docs/greenfield.md` step 4): its components, in C
  (`js_runtime/jsx_native.nim`: fibers matched by key, else place and
  function; hooks `useState` / `useReducer` / `useMemo` / `useCallback` /
  `useRef`, `useEffect` run before the tree is drawn, `createContext` /
  `useContext`; `get()` its root component; a component's record made at
  its first hook, signal or context read). `memo(Component)` is the tree's
  props comparison and `signal()` marks the components that read it: a
  handler that set states and signals alone runs the marked components
  where they stand, no `get()` (a `frameos.setState` in it asks for a whole
  `get()`, which reads the scene's state). An element is no fiber: it is the node it
  is read into, matched by its place and what it says (its tag and props
  hashed in C as they are read, `frameos_tree_props`, kept as the node's
  `mark`: `jsx.nim` `treeRead`), and a component's output is kept with a
  placeholder where a component of its own stands and put together
  (`assemble`), so a node is the object it was unless something under it
  changed. A handler is numbered by its component (blocks of 32 of the
  tree's table, `frameos_tree_block`), never by the render. A component
  runs after `get()` returns, as in React (2026-12-19: the owner's choice,
  for one model; what the UX bench found first is in `docs/greenfield.md`
  4.7). An `<svg>` an app returns, `frameos.draw` and `frameos.measure`
  are drawings, read once by the same reader with no tree (`jsxDrawing`),
  and so are an app's own tests' calls of `get()` (`treeKept`). An `<svg>`
  get() returns is read against the one a kept frame holds, and pixie takes
  the elements of the nodes it sees again from that frame's parse (parseSvg
  `spans` / `previous`): a node the reader made is never changed after, or
  a parse takes it for what it said before. One reader,
  no second walker: a new attribute goes in `jsx.nim` `element` once, a new
  way into the reader is a drawing or the tree. A kept node says what its
  element said and nothing else, so what a node takes from anywhere else (a
  picture by its ref, a theme's look) runs its component again when that
  is another (`CompOut.pictures`, `JsxMemo.themed`): a new one of those
  gets a mark, or a kept node shows the old one. A handler is found through its
  component at the call (`treeHandler`), and so is a `ref={...}`, numbered
  with the handlers in C and in Nim alike (`frameos_tree_props`, `refAttr`):
  a tree with a ref runs its effects after the layout, its refs given the
  boxes laid out first, and lays out again what they set before anything is
  drawn (`treeAfterLayout`, `setRefs`; docs/jsx-ui.md "Refs to elements").
  A render is a transaction: nothing on the panel or in the kept frames
  changes until it draws, so one under way is dropped for a press waiting
  (`renderDropAsked`, an ESP32's `fos_client_press_waiting`; the firmware's
  `frameos_nim_render_panel` 2), its draw given up mid-way into a buffer not
  on the glass (`DrawDropped`, the boxes it was drawing kept as the record's
  `dirty`): a new step between the
  layout and the draw that writes the panel or a record breaks that, and a
  new host that can answer the question sets the hook. Scene code runs wherever the tree
  reads props and components: the C holds what it walks, and
  `test_jsx_tree.nim` has the hostile cases, run under ASan when the C
  changes (`-d:useMalloc --passC:-fsanitize=address
  --passL:-fsanitize=address`). The prelude's `__frameosJsx` is a property
  of the global object, never a `const`: a global lexical binding hides the
  C factory that is installed as that property (it did until 2026-12-08).
- Flash is the budget: the layer cost +37.3 KB on the ESP32-S3 image. A new
  class goes in `ui/fos_style.c` (a row of its table where it sets one field),
  an element in `layout.nim`, and either in `docs/jsx-ui.md`
  and the scene guide's JSX section, and the PR says what it cost (the
  firmware-size comment). Keep the reader allocation-free (classes read in
  place against packed word lists, `boundChecks`/`raises` pushed off): the
  first straightforward version was twice the size.

## Experimental e-paper waveforms: `docs/epaper-waveforms.md`

- `docs/epaper-waveforms.json` is the table (ids, codes, the panels each
  waveform is written for, its warning, its options and its credit, and the
  one `risk` sentence);
  `frameos/tools/generate_epaper_waveforms.py` writes the C, Nim, Python,
  TypeScript and Swift copies and the Android kit's JSON, and checks the
  cloud contract's `epaper_waveform` enum (the backend suite runs `--check`). Never list a
  waveform or a panel by hand.
- A panel driver asks `EPD_Waveform_Take` before each refresh and tells
  `EPD_Waveform_Note` after: the first refresh after boot and every
  `stock_every`th are the panel's own, and anything that fails falls back to
  it. Never send a custom waveform to a panel that is not in the table.
- **What an owner may change about a waveform is an option in the table**
  (`stock_every`, a Fastwave table's drive frames, Pulse's profile), read in
  the driver's C with `EPD_WaveformOption`. A frame keeps them as one text of
  `name=value` pairs (the contract's `epaper_waveform_options`, beside
  `epaper_waveform` wherever that goes) that only `EPD_SetWaveformOptions`
  reads: no plane, app or page parses or checks the pairs, and a new knob is
  a row in the table and a read in C, never a setting of its own.
- **A stock refresh that clears ghosts is never the answer to an update**
  where the waveform has a `stock_quiet_ms`: it is owed
  (`EPD_Waveform_StockOwed`) and the host draws the same picture again in a
  quiet moment (an ESP32's idle wait, `stock_refresh_if_quiet`; a Pi's driver
  callback in `waveshare.nim`), or after `stock_late` more updates. A new
  host, or a new way to refresh such a panel, keeps that.
- **Wherever a waveform is picked, its credit shows** (the SPA's
  `EpaperWaveformField`, the phone apps, the frame page): the work, its author,
  its licence and a link, and with any but the panel's own the `risk`
  sentence, in bold and red (on the frame's page red where the panel has
  it): at the owner's own risk, no liability. The ported code keeps its
  licence in `docs/licenses/` and its attribution in the file's header.

## Real-time rendering: `docs/realtime-rendering.md`

- A scene below a one-second `refreshInterval`, on an LCD, **animates** on the
  ESP32 (`main/fos_animation.c`, host-tested): frames paced in microseconds,
  the per-pass pulls, sensors and settings pushes once a second, one frame in
  ten seconds logged in full — its `render:done` is what a deploy waits for —
  with a `render:animation` summary of the quiet frames between. A new
  per-pass step in `fos_client.c` goes inside the `housekeeping` block unless
  it must run every frame, and a new per-frame log line costs frames: every
  line also goes out on the 115200-baud console.
- **The canvas is the panel where it can be.** An RGB565 LCD's canvas is its
  back frame buffer (`fos_display_render_target`, `frameos_nim_render_panel`:
  nothing packed, the blit a buffer switch); a sixteen-grey panel draws in
  pixie's `pfGray4`, half a byte a pixel in the panel buffer's own layout, every
  store dithered through the 4x4 ordered matrix (a new row copy in pixie uses
  `copyPixelRow`, and never copies a row down into a dithered gradient) and,
  unrotated on the ESP32, in the reserved panel buffer itself
  (`frameos_nim_share_canvas`: a new borrower of `fos_framebuffer_acquire`
  draws over the canvas and is counted for it), and any
  other grey or black-and-white panel in pixie's luma surface. The canvas rule has five copies
  (`frameos_display.h` lists them, `docs/device-limits-fixtures.json` pins
  two): change them together. A Pi with a 16 bpp RGB565 framebuffer (a
  HyperPixel 4.0) gets the same idea: one kept `pfRgb565` canvas
  (`frameos/panel_canvas.nim`, offered by the driver through
  `frameos_driver_panel_canvas`), and the framebuffer driver writes only the
  rows that changed (`drivers/frameBuffer/panel_push.nim`). A new write into
  that canvas that is not the scene's render calls `notePanelCanvasWritten`.
- **The background is owed, not painted** (`ExecutionContext.backgroundPending`).
  Anything that draws into the canvas other than a flow node calls
  `paintPendingBackground` first; a producer that takes the live canvas gets
  it painted by `takeDecodeTarget`, unless it settles it itself
  (`deferBackground` + `takeOwedBackground`, as the SVG path does with pixie's
  `coversOpaque`). `test_background_deferral.nim` starts from a canvas holding
  an old frame, so a debt nobody paid shows.
- **A box that scrolls is a layer while it moves** (`docs/jsx-ui.md` of that
  name): a ring of its content's rows kept in the canvas's format
  (`utils/svg_frames.nim` `drawScrollLayer`) while a finger scrolls it or it
  glides, within the copy budget `scene_rhythm` keeps for its copies and the
  layers together, refused before allocating (one free block), and let go
  before a whole `get()` at rest that anything but the box's own `onScroll`
  asked for (`UiTarget.otherAsked`: a new cause of a whole `get()` sets it),
  with its app and when render memory is short: a cache never holds memory a
  scene's next `get()` needs (the UX bench's Browser in a SenseCAP's memory). A new thing the layout fills into its
  nodes after the layout (a picture, a video, a scene) is filled before the
  layers draw (`imageFromJsx`), and a new way a layer's content can change
  without new nodes is a canvas log, or the layer shows the old rows.
  A frame's copy of a ring is one block where its rows are whole rows of the
  panel's buffer, and an ESP32 copies such a block by DMA (pixie's
  `blockCopier`, `fos_dma_copy.c`: PSRAM to PSRAM, 64-byte aligned, 64 KB
  and up, the render task waiting for it). An image whose columns outside
  its views may be written over says so (`Image.scratchColumns`, a ring as
  wide as the panel): never set it on a picture something else shows.
- **Nothing walks the PSRAM heap.** `heap_caps_get_largest_free_block` holds
  the heap's lock for the whole walk (5–10 ms in a fragmented heap, even on
  core 0), and core 1 waits for it with interrupts masked, the RGB LCD's
  refill among them: a lost frame, which people see as a flicker. Ask
  `fos_heap_largest_free_block` (`availableRenderBytes()`), which tries a few
  blocks instead, for the one big allocation that needs it, and the free
  total (`availableRenderHeadroomBytes()`) per frame. A path that has already
  failed may walk for its log line.
- A frame that stays awake keeps its scene's JS interpreters between renders
  (`settleIdleJsAppRuntimes`; one holding a UI's handlers goes only when an
  allocation failed, and any discard is logged and, if it cost taps, shown on
  the panel: `reportInterpreterDiscards`), and a whole-frame UI or SVG on an
  LCD repaints only its damage (`utils/svg_frames.nim`, keyed on the
  firmware's write count per buffer; a UI's from its display list's items, an
  app's `<svg>` from pixie's `damageRects`): a new writer into an LCD buffer
  that is not a render in place calls `fos_display_mark_written`. A box that
  scrolled has its pixels moved instead where that is exactly what drawing
  gives (`display_list.nim` `scrollMove`, `movable`; docs/jsx-ui.md "A box
  that scrolled moves"): a new kind of item, or a store that depends on the
  pixel's place (a dither), is one `movable` refuses until a test shows it
  moves exactly.
  Something that draws whole frames from an SVG of its own and forgets what
  the rectangles held keeps the buffers' records
  (`forgetPanelRegions(wholeFrames = false)`, as `drawUi` does): forgotten
  at every render, the switcher never had a frame to compare on an LCD.
- **Partial refresh on e-paper** (doc section of that name): a panel in
  `PARTIAL_PANELS` updates through `fos_display_update`, which keeps the exact
  picture on the glass, and `panel_damage.nim` dithers only the runs of the
  canvas that changed (a whole-frame Floyd-Steinberg would move every grey
  pixel below a change). A new way to put pixels on the glass goes through
  `fos_display_blit` or `fos_display_update`, or the copy goes stale; the
  panel stays awake between updates, so the chip's deep sleep parks it first
  (`fos_display_park`). The IT8951 (the reTerminal E1003) keeps the picture
  itself: `it8951.c` hashes tiles of the packed buffer and the table's
  `changed` / `clean` / `owed` replace the copy, because 1.25 MiB more does
  not fit an 8 MB board. Before a tap's upload it hashes only the render's box
  (`fos_display_hint_damage`, from `frameos_nim_render_damage`) and the whole
  picture once the waveform runs: a new way onto the glass or into the canvas
  that is not the render's own update goes through `fos_display_blit` /
  `fos_display_quick_update` or calls `fos_display_hint_forget`, or its pixels
  go up a waveform late (logged `changed outside the render's box`). Only GC16 (greys) and DU (pure black and white) draw
  on its waveform file: while someone taps, and for pictures coming quickly
  (`fos_pictures_fast`: an animation, a clock's seconds), it is one DU over
  all that changed, greys as a halftone, and GC16 once they stop
  (`fos_display_settle_due`).
  The IT8951 runs one waveform at a time (probed: a load elsewhere waits it
  out too), so a stroke being drawn is one DU after another: the driver
  uploads the changed tile runs exactly (up to 64), times each waveform's end
  off HRDY, and a render the scene asked for after input starts only as late
  as lets its picture be ready as the glass frees (`glass_slot_wait`,
  `fos_glass_slot_wait_us`; doc section "A stroke on e-paper"). Drawing scenes
  ask for a render at every move on every panel and keep `e.points`: never a
  pace of their own.
  While someone taps, slow chores wait (`input_hold_on()` in `fos_client.c`, the
  rule in `fos_animation.c`): the render task drains the touch queue, so a new
  network call or flash write on it goes behind the hold too, and a full refresh
  that only clears ghosts waits for the idle frame. Whether the ghosts are due
  one is the glass's wear, the pixels flipped per 16x16 tile since the last full
  refresh (`fos_ghost_add`, doc section "The ghosts, counted where they are"),
  never a count of updates or a timer, but for the voltages': a glass whose
  driver says how long they have been on in one stretch (the Sticky's SSD2677,
  which goes muddy under them) is owed a full refresh from 20 s of it,
  whatever its wear, taken in the first quiet second (the stock refresh's
  quiet and calls, `fos_display_stock_wait_ms`) and, on a frame that never
  goes quiet, at 30 s in the place of an update, whoever taps
  (`FOS_VOLTAGES_ON_OWED_US`, `FOS_VOLTAGES_ON_MOST_US`; a new wait of the
  render task between pictures runs `stock_refresh_if_quiet` and
  `fos_display_park_if_idle`, or the voltages stay up through it). Better
  still, a chore leaves
  the render task: scene state is written by `scene_state_writer_task`
  (`main.c`), a frame that stays awake does its backend round trips (logs,
  picture push, pulls) on `backend_link_task` in `fos_client.c`, which applies
  nothing: a new pull hands its result to the render task the same way (and
  `link_hand_back` runs it before a deep sleep); a backend scene set is
  downloaded there, parsed on the render task and written by the scene
  store's own task (`store_task` in `fos_scenes.c`, paced around renders and
  taps: a flash write stalls both cores), and an
  e-paper driver starts its refresh and waits for it only before
  the panel's next use (`finish_waveforms`, `EPD_3in97_WaitPending`). A full
  refresh of any other SPI panel runs on the display's own task
  (`refresh_task` in `frameos_display.c`, the picture copied, the newest one
  next, `fos_refresh_queue.c`): a new panel entry point calls `refresh_wait`
  first (`test_esp32_refresh_queue.py` reads every bus taker for it), and a timed
  render waits while `fos_display_refreshing()`. Where an SD card shares the
  panel's bus (the E-series), the panel lends it for every wait it sleeps
  through with its chip selects high (`DEV_Delay_ms`, `fos_bus_share.h`): a
  panel chip select written behind `DEV_Digital_Write` would let a card clock
  the panel (`test_esp32_bus_share.py` reads for it). A touch
  board runs at 240 MHz like an LCD (`cpu_240` in `main.c`).
- **Keys on a slow panel** (`docs/realtime-rendering.md` of that name): on
  an e-paper that refreshes whole and slowly, a render a key asked for waits
  for the keys to be quiet a tenth of the last refresh, 1 s at most
  (`key_gather_wait`, the rule in `fos_animation.c`), from the idle wait and
  from a key's wake alike; a burst of presses is one refresh.
- **A press shows at once** (`docs/realtime-rendering.md` of that name,
  `fos_press.h`): an LCD's touch task shades the element under a finger (the
  press map's `taken` 3, `lcd_press.c`) in the buffer on the glass at its
  first report, before any render, under the loading mark's lock; the next
  present puts it away. A scene that hears every press itself still says its
  elements' boxes first in the map a board keeps (`pressMap`'s `elements`),
  or none of its buttons is lit; the settings and the scene list, which hear
  them only to know somebody is there, are elements alone
  (`takesPresses`). Only what a press does something to is in the map
  (`fos_ui_takes`: never a box that only scrolls), because e-paper clicks
  the buzzer by it. E-paper
  lights the LED until the answer's waveform
  has run and, on a scene whose taps are slow, inks the box with one DU
  (`fos_display_glass_rect`: its tiles `stale` until an update sends the
  picture's own). A new writer into the scanned LCD buffer takes that lock and
  moves the buffer's count; one off the render task leaves it moved
  (`svg_frames.nim` checks the count after a copy). `touch tap` on the console
  is a finger through the touch task, for the bench.
- **A slow scene switch shows the loading mark** (`frameos/loading_mark.nim`,
  one drawing for both runtimes; doc section "A switch that takes a while"):
  after 200 ms without the new scene's first frame, a thread (Pi,
  `loading_mark_panel.nim`, straight into /dev/fb0) or a core-0 task (ESP32,
  `lcd_loading.c` + `lcd_st7701s_rgb.c`) draws it over the picture showing,
  and the next frame put on the panel ends it. A host's switch begins it
  (runner.nim `beginSceneLoading`, fos_scenes.c at apply), and so does every
  render pass somebody waits for (`rhythmAwaited`: a scene whose own interval
  is 5 s or more, on a pass that runs it, so a slow refresh shows it with nothing
  asking and a clock bar ticking every second does not), never the dispatcher. The mark writes behind the driver, so on a Pi every push to the
  driver goes through `withLoadingMarkAway`, and on the ESP32 every present
  runs `present_back` (which puts it away): a new push or present path keeps
  that, or the driver's row diff and the damage repaint go wrong. The
  firmware's e-paper has no mark: a load someone at the frame asked for chirps
  quietly on the buzzer instead (`fos_client_loading_begin`). The
  firmware builds RGB565 alone, with no flip, round panel or log line
  (`Only565`, `Flips`, `RoundPanels`, for flash): an option added later is
  the Pi's unless the ESP32 needs it, and the PR says what it cost there.
  A Pi's **mouse cursor** writes behind the driver the same way
  (`frameos/cursor_panel.nim`, docs/events.md "The cursor"): drawn into
  `/dev/fb0` over a kept copy, never into the canvas or any image, and
  `pushToPanel` puts it away before the driver writes and back after
  (`putCursorAway` / `putCursorBack`, inside `withLoadingMarkAway`): a new
  push path does both.
- **The 8-bit palette mode** (`frameos.pixels(cells, palette, options)`,
  `imageFromPixels` in `app_runtime.nim`, docs/realtime-rendering.md): a byte
  a cell into up to 256 colors, written into the panel buffer, which keeps the
  cells and colors it holds (`PixelFrame`) so only cells whose index or color
  changed are written, a cycled palette included. It is the one raster API, kept
  small for flash: RGBA cells, layers and writes into a canvas were built and
  taken out (#666). Bring one back only with a scene that needs it and the
  firmware-size comment's number.
- **A pixel loop can use both cores** (`components/frameos_nim/fos_rows.c`):
  `fos_rows_run` hands a job's rows out in blocks to the render task and a
  helper on the other core (resample.nim's draw is the first job). The job
  runs on a task the Nim runtime knows nothing about: plain values and
  pointers only, no ref, no allocation, no log, nothing that raises.

## What a JS app reads: plain objects (`docs/greenfield.md` step 2)

- `app.config`, `app.state` and `app.frame` are frozen plain objects made
  when the app first reads them (the app object's getters, `jsGetAppMeta`)
  and let go by `syncAppViews` (`js_runtime/app_runtime.nim`) only when what
  they show moved; `context` is one object an app keeps, the prelude
  setting only the values a call changed (`contextArgs` hands them); what moves by itself (the
  battery, `nextSleep`, the payload, the canvas) is a getter. On an
  ESP32-S3 a native call is ~0.12 ms and a JS object ~15 µs a property:
  never build per call what an app may not read (the scene start paid
  6 ms an app for views it built eagerly, 2026-12-07). The runtime makes
  a view with QuickJS's own calls (`buildValuesView`, `buildFrameView`),
  never a loop in the prelude, and converts an object or array value when
  the app reads it, not when the view is made (the prelude's builders
  were 24 ms of a desktop's start, 2026-12-09).
  The views compare the values they were built from by identity, so **a
  scene's state and an app's config are changed by replacing a key's value
  (`node[key] = value`), never by changing a value in place**, tests
  included (copy, change, put back). An object an app reads from them is a
  copy it may change and save with `setState`.
- The natives take what the app hands over as JS values, read by
  `jsPlainToJson` (`runtime.nim`) the way JSON.stringify reads them; JSON
  text stays only where the far side is text (the host's `storeAction` and
  frame / code ops, `remember`, an HTTP body). A new native takes objects.

## Big text in a JS app: `frameos.openLines`

- A JS app's field with `"capabilities": { "byteIter": {} }` gets a spooled body
  as a stream instead of a string (`setDynamicJsAppField`, kept on the runtime
  in `spoolFields`), and `frameos.openLines` / `nextLine` / `nextBlock` read it
  in one window (`frameos/utils/line_reader.nim`; the stream API gets it too).
  The filters run natively on purpose: `only` drops a line before it is a JS
  string, because the JS heap and the 20 s interpreter budget are what limit a
  long feed on an ESP32. `repo/apps/json/icalJson` is the worked example; a
  new reader option is a `LineOptions` field and `openLines`'s row in
  `docs/frameos-api.json`. A reader lives for the call that opened it, and a
  temp file stays on the card while a reader holds its spool.
- On an ESP32 a body read this way may be 16 MiB where a card is mounted and
  nobody set the frame's HTTP limit (`streamMaxBytes` in `app_runtime.nim`),
  else that limit (4 MiB). `test_big_feed.nim` draws the Calendar sample from
  a 6 MB feed through a file. A feed downloaded again is read again, the same
  bytes or not: its events go by the clock (docs/graph-interpreter.md).

## Async JavaScript: `docs/async-js.md`

- Experimental, on a Pi and on an ESP32 that stays awake: `fetch` (a
  `Response`), the timers, `frameos.sleep` (promises), `frameos.useFetch`
  for `get()`, an async `init()` that goes on between renders (reading the
  newest config: `JsAppRuntime.liveConfig`), `AbortController` /
  `AbortSignal.timeout` for `fetch`, and
  `<img src="https://…">`, which the runtime fetches at the size laid out
  (`fillUrlImages`, after the layout) and draws when it is in: where it waits
  is the runtime's call (e-paper, a deep sleeper and wasm fetch in the
  render), never an option of the app's. Every interpreter stays on the
  thread that renders; a request goes to the I/O as values
  (`js_runtime/js_io.nim`: a Pi's four worker threads, an ESP32's on-demand
  task `components/frameos_nim/fos_js_io.c`, one TLS session at a time, which
  also runs the scene store's work: `fos_js_io_run`) and its answer comes
  back the same way. `pumpJsAsync` (`js_runtime/js_async.nim`) settles
  promises between renders: the Pi runner's message loop, the ESP32's
  `frameos_nim_tick` in the idle wait, where answers wait only while a tap is
  queued or 250 ms old (`fos_client_input_pending`), never the 10 s input
  hold. A runtime nothing pumps (`asyncPumped` false: wasm, a deep sleeper)
  answers the same calls blocking, so a scene written this way works
  everywhere. A slow scene is usually a render waiting on the network: move
  the wait into `<img src>`, `useFetch` or an async `init()`, never a
  `setNextSleep` loop around a synchronous `fetchImage` (what froze the Scene
  store, 2026-11-15). Not in the scene guide or `appTypeDeclarations.ts` yet
  (`published: false` in `docs/frameos-api.json`): making it public is its rows
  there, the guide, plus the AI evals.
- **A body bigger than memory is read in pieces**: `fetch(url, { onChunk })`
  (the doc's "A response in pieces"; `fetch.chunks` says a runtime has it).
  An ESP32's I/O task reads the body off the socket a piece at a time
  (`fos_js_io.c` `run_stream`, the glue's `fos_nim_http_stream_open_text`,
  gzip inflated by the ROM's tinfl), two pieces queued at most, and the pump
  hands each to the prelude's `__frameosChunk`; a `false` from the app, an
  abort or an interpreter gone stops the read (`cancelJsIo`). Where nothing
  pumps the pieces come inside the `fetch()` call (`jsFetchStream`). A Pi
  has the body whole first and cuts it up. The text rules (a character two
  pieces share, Windows-1252 for what is not UTF-8) are `utils/piece_text.nim`,
  one module for every runtime. A new way to get a big text into a JS app
  goes through it, never a bigger string.

## Reading the web on a frame: `docs/html-slim.md`

- **The runtime slims a page; the app reads it.** A page as its server
  sends it is mostly what an app has no use for (CNN's front page: 7 MB
  around 26 KB of words), and QuickJS on an ESP32 walks a string slowly (a
  loop iteration 4 to 6 µs, a regular expression over one tag ~175 µs).
  `fetch(url, { onChunk, slim: { keep, drop, bare, classes } })` hands the
  app HTML with its scripts, style sheets, comments and unlisted attributes
  gone and the rest written one way (`<name a="v">`, every `<` a tag, white
  space one space), by `frameos/src/frameos/utils/html_slim.nim` as the
  bytes come: one implementation for a Pi, an ESP32 and the wasm runtime,
  hooked in where a streamed piece becomes a JS string (`js_async.nim`
  `chunkArgs`). A change to what slimmed markup is, is the module, the doc,
  `utils/tests/test_html_slim.nim` and the Browser's reader together, and
  any cut of the input must give the same output.
- **The slimmer has the mechanism, the app has the lists and the meaning.**
  Which attributes stay, which elements go, which class words matter: the
  app passes them. What a page means (a block, a link, what is navigation,
  what is hidden, its colors) is the app's JavaScript, the Browser's
  `read.ts`. Do not move a rule about pages into the module: a reader in the
  runtime was built (30 KB of flash, 0.03 s a page) and taken out for its
  size the same day (2026-11-24); a second of reading in JavaScript was the
  owner's call. What keeps that second a second: the reader finds its way
  with `indexOf` on what the slimmer made regular, and runs no regular
  expression and no loop over letters per tag.
- **The Browser sample** (`repo/scenes/samples/Browser`) is its user, a
  browser the way Lynx and Opera Mini were: no style sheets fetched, no
  scripts run, a page in one column in the frame's type. `read.ts` reads
  slimmed HTML into the page, `page.ts` is the page (and feeds, plain text,
  Markdown, JSON), `lay.ts` breaks it into
  lines as far down as is looked at, with the built-in face's letter widths
  from a table (a line is drawn as one row that does not wrap, so the page's
  height is known before anything is drawn), `app.tsx` draws the rows that
  show, in the colors the page's own markup states (a `bgcolor`, a
  `<font color>`, an element's own `style`, the site's `theme-color`; what
  reads on what is `inkOn`'s). **Every letter drawn is a node the frame keeps** (a screenful of
  text is a thousand, three times that was one 380 KB block on an 8 MB
  board): draw what shows and a little around it, in pieces with a fixed
  place in the tree (`CHUNK`, `GROUP`), so the keys' ring stays on its link
  while the page scrolls. The page before stays up while the next one comes.

## Video: `docs/video.md`

- A Linux frame plays video through an ffmpeg CHILD PROCESS, never a linked
  libav: `frameos/video/player.nim` (a reader thread per video, a ring of
  frames in shared memory, no ref across threads) and `video/args.nim` (the
  command lines, pure). ffmpeg scales each frame to the `<img>`'s box in the
  canvas's pixel format, so the render thread's share is one copy; the
  player's image is a registered canvas, so a frame repaints the video's box
  alone, and the scene's `nextSleep` is the next frame's time
  (`js_runtime/js_video.nim` `fillVideos`, after the layout).
- JS: `frameos.video(key, {src, loop, paused, start, fps, fit, headers, volume, muted})`
  drawn with `<img src={video}>`, `seekVideo`, `releaseVideo`, `videoInfo`,
  `videoFrame`; one native, `jsVideo(op, json)`. An ESP32 and the preview
  answer "cannot play it" (`id` 0, `state` `error`) and draw nothing: keep the
  stub that small. A URL goes through `spawn_guard.nim` (pinned, protocol and
  playlist whitelists): a video is no shell command, and a cloud-managed Pi
  plays it. A new source of frames goes through the same guard. ffmpeg
  follows a redirect wherever it leads and has no option against it, so every
  child that is given a source is started through `held` (`player.nim`):
  while the deny holds the URL, under the runtime's net guard
  (`frameos/net_guard.nim`, the `net-guard` command; docs/lan-access.md "A
  child process"), which puts each connect of the child to the HTTP client's
  rule. A new child given a scene's URL is started the same way:
  `test_video_guard.nim` reads the two modules for one that is not.
- Scenes that call these need `video` (`utils/sceneNeeds.ts` `VIDEO_CALL`,
  the backend's `scenes_use_ffmpeg` installs `ffmpeg` on Raspberry Pi OS, an
  ESP32's store asks `without=video`; `frameos.audio` the same with
  `sound`): keep the three alike. A scene that
  states `settings.needs` is taken at its word, `video` included: Files plays
  video on a Pi, lists none on an ESP32 and states its needs without it, and
  so do Plex and Jellyfin (their players). The samples are Video player,
  Files (its viewer), Immich videos, Camera wall, Video from URL, Archive
  films, Slow movie, Webcam (RTSP), Plex and Jellyfin, all out of the playground.

## ESP32 memory: `docs/esp32-memory.md`

- Nim's allocator cannot refuse: on the device a failed allocation spends the
  1 MB emergency reserve, and without one it is a longjmp out of the render
  that leaks what the render held (the JS interpreters it was in included).
  **An allocation the size of a download asks first**
  (`memory.makeRoomForBlock`, as `http_client.requireRoomForBody` does) and
  raises an error its node can show. A text an app only parses is never made
  a string of: `frameos.fetchJson` parses the block the body came in
  (`boundedGetWhole`), and a body with a stated length is one block of that
  size (`fos_http_chunks.h`).
- An SVG that is drawn once and let go is parsed with pixie's `lateData`
  (`renderSvgIntoTarget`, `decodeSvgWithFallback`, `frameos.draw`): a long
  path's commands exist only while it is drawn. A parse kept for its damage
  (`svg_frames.nim`: an app's `<svg>` drawn whole, a UI's list item of one)
  is not.
- **A loaded scene keeps none of its apps' files** (the doc's "What a loaded
  scene keeps"): the scene reader takes a `SceneFiles` (where the scene's
  JSON lives: a file on disk, an ESP32's slot or the preview's payload by id
  through `sceneFileReader`) and keeps only the apps' keywords; an app reads
  its files when its interpreter starts and drops them after the compile
  (`JsAppRuntime.reload`). A new place that parses scenes says where their
  JSON lives, or passes `sfResident`, which keeps it all. No frame is sent
  an app's `*.test.*` files (`scenes_for_frame` / `scenesForFrame`).
- **JavaScript stops a fixed way above the end of the render task's stack**
  (`fos_js_stack_for`), not below where its runtime was made: 13 KB for
  running code, 6 KB for a compile, whose parser calls nothing native. A
  `JS_Eval` that parses scene code goes through `burrito.compileStack`. A
  scene in a layout starts 5 KB further down than alone and one in a split in
  a layout more, so a change that adds frames between a render and an app's
  compile or `get()` is run through the bench's `layouts` suite (a user's
  Agenda drew `SyntaxError: stack overflow` in its layout, 2026.12.3).
- **Nim 2.2 never frees what two shapes of code overwrite** (the doc's "What
  Nim 2.2 never frees"): a ref, string or seq written in a loop or a branch and
  then again in the block that declares it, and `return value` where `result`
  already holds something. Keep the loop's in a `let` of its own, and write
  `result = value` then `return`. A clock's text node lost 1.7 KB a change that
  way (2026.12.3 to 2026.12.8).
- Measure on the board (`-d:memProbe`, `heapinfo`'s `min_ever_free`) and add
  what you find to the doc: a host model has been wrong both ways.
- **A scene's HTTPS request resumes its host's TLS session** (ESP32:
  `fos_tls_sessions.h`, `frameos_nim_glue.c` "TLS sessions resumed", the
  numbers in `embedded/esp32/README.md`): a full ECDSA handshake is 2 to 3 s
  there, a resumed one a few hundred ms. Every `mbedtls_ssl_handshake` of the
  firmware goes through a linker wrap that is the real call unless
  `http_open_request` marked the task (`tls_resume_begin` / `_end` around
  each connect, a session only ever offered to the host and port it came
  from). ESP-IDF's dynamic buffers leave a too-small receive buffer behind at
  the states a resumed handshake skips, so a connection that offers a session
  is stepped by `tls_handshake_resuming`: a new way to offer one goes through
  it, never `mbedtls_ssl_set_session` alone. No connection is kept open.
- **A body is read through `fos_http_read`** (`components/frameos_nim/include/fos_http_read.h`;
  a stream through its one door, `stream_read_client`), never
  `esp_http_client_read` alone: mbedTLS forbids reading a connection again
  after a fatal error, and ESP-IDF hands an AES operation that found no DMA
  memory over as a clean close's short read, so the next read broke the PSRAM
  heap (the SenseCAP's Gallery with internal RAM short, 2026-12-21).

## Retiring a built-in Nim app: `docs/retired-apps.json` is the contract

- A Nim app that gets a repo JavaScript replacement (`data/immich` →
  `repo/apps/image/immich`) is deleted in the same change and listed in
  `docs/retired-apps.json`. Stored scenes become the JS app (backend alembic
  migration + import doors; the cloud converts at read time, its zips are
  immutable), every path to a device sends what that runtime reads (older
  firmware gets the Nim keyword back), and the Linux runtime runs the
  replacement for a scene still on disk. `docs/retired-apps.md` has the
  steps; run `python3 frameos/tools/generate_retired_apps.py` after touching
  the contract or a replacement's files (`test_retired_apps.py` checks it).
- An app that goes without a replacement (`data/chromiumScreenshot`) is first
  `"deprecated": true` in its config.json: no picker and no AI or MCP app list
  offers it, and scenes that have it work, edit and lint as before. A new list
  of apps to pick from goes through `offeredApps` / `get_offered_app_configs`
  / `searchApps`; a lookup by keyword never does.
- A port must behave like the Nim app on an ESP32 too: a deep-sleeping one
  tears every idle JS interpreter down after each render, and one that stays
  awake (and the editor's preview running as one, which a tapped scene needs)
  does when memory runs short, so state that
  outlives a render goes through `frameos.remember` / `recall`, not module
  variables; a
  throw in `get()` fails the node like a raising Nim app (defaulted args, no
  cache entry). Port the Nim tests to `js_runtime/tests/test_<app>_js_app.nim`
  with `jsHttpRequestHook` / `contextDownloadHook`, and give the contract the
  first runtime with every bridge call the port makes (2026.10.13 for
  `remember`, `app.frame.embedded`, `fetchImage` `exif`).

## Per-photo colour profiles: `docs/asset-color-profiles.md` is the contract

- A photo may carry a `<image>.frameos.json` sidecar (exposure, white point,
  tonal tints, per-hue HSL, an optional
  dither palette). `frameos/src/frameos/utils/asset_colors.nim` applies it on
  every runtime, its arithmetic in C beside it (`fos_asset_colors.c`, one
  file for every host); `frontend/src/utils/assetColors/` previews it with a
  port of the panel dither. The two are pinned to the same parity vectors
  (`test_asset_colors.nim`, `shared-spa/asset-colors.test.ts`): change the
  arithmetic on one side and the other, and refresh both vectors. The name
  is deliberately not dot-prefixed (device write paths refuse hidden names).
- The frame itself fits every drawn image into its palette's range by default
  (frame.json `colors.autoFit`, applied by the CONSUMER — `apps/render/image`
  and the JS draw call — on the rectangle it drew, never by the producer, whose
  output is cached) and runs a frame-wide `colors.global` correction on the
  finished canvas. A new control-plane key goes through the cloud contract
  (`docs/cloud-frames-contract.json` + generator), the backend column, the SPA
  key lists AND the settings nav list in `FrameWorkspace.tsx`.
- **Two dithers for color inks** (`colors.dither`, the doc's "The two
  dithers"). FrameOS Neutral, the default, works on sRGB numbers and stays byte
  for byte what it was; nothing of the other is made or kept for it. FrameOS
  Warm (`utils/ink_light.nim`) dithers in light: the error rows are linear light, a color the
  inks cannot mix keeps its hue (never the nearest mix by distance: it turned
  faces yellow), grey is the panel's own white darkened, pure colors aim at
  their ink in narrow bands of hue (wider ones turned an orange hat tan), and
  white, black and each ink are solid. The fit lifts midtones and looks after a
  photo's colors (`photoRow`: warmth, calmer leaves, paler skin and lips,
  whiter whites, sharper leaves and shaded faces), in place with a few rows kept, never a second
  picture. Every number of it was judged by the owner on a 13.3" Spectra 6
  (2026-12-23), so a change to one is judged on glass again. Both looks and
  both walks (`forEachPaletteDithered`, `palette_pack.nim`) go through one row
  loop (`utils/dither_rows.nim`). Warm is written twice, never in a
  plane's packer: the runtime packs what a plane renders for a panel
  (`frameos_wasm_pack_panel`, docs/server-rendering.md "Packing"), and a page
  draws it with the port (`utils/assetColors/inkLight.ts`, asked for through
  `panelLook.ts`'s `fitToPanel` and `ditherToPanel`), pinned by
  `docs/ink-light-fixtures.json`: change the Nim, the port and the corpus
  together.

## Photos: `docs/photos.md` is the contract

- Photos (the rail button after Apps) is a library of albums on the control
  plane, played by frames through share links. One HTTP contract
  (`/api/photos/...`, `docs/photos.md`) for both planes, and one data model:
  the backend keeps the cloud's tables in SQLite (`photo_entry`,
  `photo_share`) and the bytes in an object store under `photos/<sha256>`
  (`backend/app/utils/photos.py`, `object_store.py`: a directory under
  `FRAMEOS_PHOTOS_DIR` by default, an S3/R2 bucket when the
  `FRAMEOS_PHOTOS_S3_*` keys are set); the cloud keeps rows in Postgres and
  bytes in R2 under random keys (`cloud/apps/auth-web/src/lib/photos/`). A
  change to a route, shape or status code lands on both and in the doc.
- Frames never get the owner's credentials: a scene carries a share link
  (`pk_...`) in the `repo/apps/image/photoAlbum` node's config and asks for
  one photo per render (`/shared/{token}/photo?index=`), keeping its place in
  a disk-persisted state field. The share routes are on the backend's public
  router and are rate limited.
- A photo's color profile (the asset sidecar's `colors`, docs "Colors") is a
  `<photo>.frameos.json` sidecar on the backend (the path rules refuse the
  suffix, so it is never listed and travels with its photo) and the `colors`
  column on the cloud. Frames get it in the share JSON and hand it to
  `frameos.fetchImage(url, {colors})`. The editor is the Assets panel's
  (`ColorEditorModal`, preview math in `utils/assetColors/preview.ts`).
- The album scene has three builders (the SPA's, and `POST /api/photos/scene`
  on each plane); `docs/photo-album-scene.json` is the scene they all must
  build, and all three tests compare with it. Change one, change all three.
  The photos MCP tools (same names on both servers) gate every write on
  `confirm`: a frame playing a shared album shows the change.
- Thumbnails are made on the server on both planes (backend Pillow, cloud
  sharp at upload), so every upload gets one, MCP and API ones included.
  sharp is the cloud's one native dependency: `next.config.ts` traces its
  libvips in (the tracer misses it) and `cloud/scripts/stage-sharp.sh` gives
  a laptop-built release the box's linux-x64 build, or refuses it.
- Cloud uploads are scanned before anything is stored (hash list,
  PhotoDNA), and a configured scanner that fails stores nothing. Not OpenAI
  moderation: it scores `sexual/minors` on text only. Any new table holding photo objects goes into
  `cloud/scripts/object-store-sweep.sh`, or the sweep deletes the photos
  (it runs weekly with `--apply` now). Account deletion removes the
  account's photo and snapshot objects itself (`src/lib/account-erasure.ts`),
  and the object backup keeps deleted `photos/` and `frames/` 30 days only.
- **Photo bytes are private on the cloud.** The share `/file` route
  redirects to a ten-minute presigned R2 GET, `publicUrl` refuses
  `photos/` keys and a Cloudflare rule blocks the prefix on the CDN alias
  (the `/admin` check "Photos off the public CDN" fails without it). Never
  hand a photo out by a public URL again.
- **Photo metadata: inform, don't punish** (the owner's rule, 2026-10-18).
  Uploads are stored exactly as sent; never strip or rewrite a photo the
  owner did not ask to change. The library reads its metadata instead (a
  location pin on the card, the viewer's Info panel, `GET
  /api/photos/metadata`) and removes the location or everything only when
  asked (`POST /api/photos/metadata`, one photo or a selection). The reader
  and both removers are `app/utils/photo_metadata.py` and
  `src/lib/photos/metadata.ts`, which must agree byte for byte, pinned by
  `docs/photo-metadata-fixtures.json`: change one, change both and run
  `tools/generate_photo_metadata_fixtures.py`.
- **A share link inside a scene is the owner's alone.** The cloud store
  refuses to make a scene that holds one public or shared, and the scene
  AIs on both planes show the model a placeholder and restore the link in
  what comes back (`share-links-in-scenes.ts`, `photo_share_links.py`). On
  frames, errors and logs name a request URL only as `scheme://host[:port]`
  (`frameos/src/frameos/utils/redacted_url.nim`, `fos_netguard_url_origin`).

## The Local API and its access key: `docs/local-api.md`

- The owner reads the frame's HTTP access key (`frameAccessKey`) on the frame's
  own screen, the frame page's Local API section, and makes a new one there;
  the cloud's Local API section is words and an example, and never gets the
  key. While it shows, the runner keeps no picture (`accessKeyShowing`, with
  the presence codes) and no app reads it (`jsFrame` drops `localApi`): a new
  sink of what the page draws keeps that. A backend holds the key, so a new one
  is made there. What the key may send is `http:write` in the events contract;
  the example's words are `localApi.ts`, both planes'. Linux and Android only:
  an ESP32's HTTP API has no such key. Not to be mixed up with Local network
  access, below.

## Local network access: cloud frames only, `docs/lan-access.md`

- On a cloud-managed frame (or one still running cloud-pushed scenes) scenes
  may not reach the LAN (Home Assistant, a NAS, `192.168.x.x`) unless the
  frame's **Local network access** is on; the provider's own endpoint is exempt
  by exact `host:port`. Standalone and self-hosted backend frames have no
  block and no switch: their access is the network's call (the owner's
  decision, 2026-10-18). Never make it a permission apps or scenes declare
  (2026-10-17).
- A frame linked **by hand** after it was in use (its own page's Link to cloud,
  a Pi's admin page) keeps the access it had: turned on as it enrolls, never
  for a link made at setup, nor while it runs scenes a cloud pushed before.
- Otherwise turning it **on** takes the six-digit code the frame draws on its panel
  (cloud `lan_access_challenge` / `lan_access_set`, or the Pi's
  `/api/network/local-access*` with an admin session). Off is free. The device
  holds the truth (`state/local_access.json`; ESP32 NVS `allow_lan`, off when
  absent) and reports it as `hardware.lanAccess`; the cloud keeps no copy.
- **A presence code must never leave the device in an image.** Draw it after
  the stored image (Pi: after `setLastImage`; ESP32: restore the rectangle
  before `store_snapshot`). Keep it away from every sink: `GET /image` (incl.
  e-ink drivers' own `toPng`), `image_get`, scene snapshots, the ESP32 BMP push,
  the `http.upload` driver.
- A check must pin the connect to the address it checked: the Pi connects by
  address, the ESP32 through `fos_netguard_pin_t` and lwIP's resolve hook.
  Checking a name and letting the client resolve it again is a DNS-rebinding
  hole. A child process (ffmpeg) has no connect of the runtime's and is never
  held by its arguments alone: it is started under the net guard
  (`net_guard.nim` `guardedCommand`), and where the kernel cannot hold it, it
  is not started.
- The blocked-request text starts with `Local network access is off for this
  frame`. The SPA's logs panel matches that prefix, so keep it on both
  runtimes.

## The backend speaks the cloud's protocol: `docs/api-triality.md` "Linked frames"

- A frame with `linked` set (`is_linked_frame`) enrolled with a claim token and
  holds the cloud's management WebSocket to this backend
  (`backend/app/ws/frame_hub.py`, the port of `cloud/apps/frame-hub`; Linux
  frames only). It has no address and no shell. **A change to the wire lands in
  both hubs**, contract and fixtures first (`docs/cloud-frames-contract.json`,
  `generate_cloud_contract.py`; the backend's walker is
  `app/utils/cloud_frames_contract.py`).
- What changes the frame is a queue row (`queue_link_command`,
  `queue_link_deploy`); a question to it is `link_request`, never a row. A new
  frame setting on the backend is a line in `_row_settings`
  (`frame_link_deploy.py`; a test holds it to the contract's Linux keys), and a
  route that calls the frame's HTTP API works for a linked frame once
  `frame_link_transport.py` answers its path.
- Service keys are pulled by the frame and stand in no queue row or log line.
- **Nothing is awaited with SQLite's write lock held**: the hub and the routes
  share a process, and the frame's next message would wait for the lock on the
  thread that has to let go of it (30 s, found with a real frame). Commit first.
- Redis channels are shared by every database of a Redis, so a message on one
  says where to look and the key or the row says whether it is so.

## Projects and sharing: cloud only, `cloud/docs/cloud-frames.md` "Projects and sharing"

- On the cloud a frame belongs to an **organization** (one owner account,
  whose plan, quota and service keys the frame runs on: `frames.account_id`
  stays the owner) and is filed in one of its **projects**, which group and
  share nothing. A **member** of the organization uses every frame of it; a
  **guest** uses the frames shared with them (`frame_shares`) and learns
  nothing else. Both come in by an invitation link the owner sends by hand
  (single use, seven days, kept as a hash, no address stored, no mail sent).
  No roles, no shared projects, no second organization yet (`cloud/SCOPE.md`).
  One-sided: a backend's organizations and projects are a route prefix, and
  it shares nothing.
- **Who may use a frame is one function**, `usableFrame` in
  `cloud/apps/auth-web/src/lib/frame-access.ts`, behind `frameForAccount`.
  A new frame route goes through `frameForAccount` and works for members and
  guests with no word of them; one that is the owner's (delete, revoke,
  confirm, re-enroll, move, share, the service-settings, voice and telemetry
  switches, a virtual frame's view link, the scenes found on the device,
  whatever spends the owner's plan) asks `frameForMemberOr` and answers a
  guest `403 guest_not_allowed`. Never compare `frame.accountId` with the
  session's account to decide access: it says whose plan and keys, not who
  may.
- **A guest never makes new code receive the owner's keys.** A scene push by
  a guest keeps at most the key grants the frame's scenes had, by scene and
  version (`assignScenesToFrame`); a guest's preview goes out with the empty
  key list on every scene (`withPreviewSettingGrants`), and a later push
  that carries a preview along stamps the list it first went out with
  (`withKeptPreviewGrants`); a version its author takes back loses its
  grant on other people's frames (`withholdKeysOfYankedVersion`); and a
  frame too old to hold a scene to its list takes no code from a guest
  (`guest_needs_newer_frameos`). A new way for code to reach a frame, or to
  grant it keys, checks who asks (`isGuestOnFrame`).
- **What one person put in a scene is not the next one's to read**: a Photos
  share link in a scene or a preview somebody else put on a frame reads as a
  placeholder to the others who use it (`PhotoLinkRedactor`). A new route
  that serves a frame's scene bodies to its users does the same.
- What a member handed out ends with the membership: their open invitation
  links and the claim tokens they minted (`removeMember`,
  `minted_by_account_id`). A new kind of thing a member makes in the owner's
  name joins it.
- A frame's project is the database's rule (`frames_project_guard`: a project
  of its owner's organization, the owner's first when none is named), so an
  insert of a frame needs no project and cannot get a wrong one. What makes
  frames for somebody (a claim token, a virtual frame) takes `project_id` and
  files the frame under that project's organization owner.
- Whatever is filed about a frame is filed under its owner whoever acted
  (`recordAuditEvent`), and read by everybody who uses the frame with what is
  another person's (an email address, an IP address) left out for a guest. A
  new list of people, or of what people did, says who sees whom, and the
  privacy page says it too. A deleted account's entries in other people's
  trails lose who it was (`forgetAccountInOtherTrails`): a new place that
  keeps one person's id in another's rows joins it.
- The hub sends a frame's events to everybody who uses it
  (`framesSharedWith`), one summary for all: what differs by reader
  (`access`, `shared_by`) is the list route's alone.
- In the SPA the rules are `frontend/src/utils/cloudProjects.ts` (pure: the
  cloud's tests replay them) under `models/projectsModel.ts`; a guest's menu
  and panels go by `isGuestFrame` in `workspaceSurfaces.ts`. A component
  under `cloud-frontend/` or a shared-spa test imports the pure modules,
  never a model that connects `framesModel` (it drags the whole SPA into the
  cloud's strict type program).

## Virtual frames: both planes, two shapes, `docs/cloud-frames.md` "Virtual frames"

- A virtual frame has no hardware: the control plane renders its scenes and
  shows the picture at a link. The self-hosted backend's is
  `backend/app/api/virtual_frame.py` (embedded mode, `platform: "virtual"`,
  `is_virtual_frame` at each route that needs to know). The cloud's is a
  paid-plan entitlement (`cloud_rendered_frames`, none on Free) and is built
  the other way round: **the frame hub runs its device**
  (`cloud/apps/frame-hub/src/virtual-device.ts`), which speaks the frame side
  of the wire contract behind an in-process socket. A cloud route, MCP tool or
  panel that works on a frame works on a virtual one; do not add an
  `is virtual` branch to a cloud route — teach the device the verb, or answer
  it `unsupported_verb` and hide the control (`workspaceSurfaces.ts`,
  `isVirtualCloudFrame`).
- **A frame is virtual because of its `virtual_frames` row**, which only the
  create route writes. `hardware.platform` is what a device says of itself:
  the SPA draws by it, the quota counts by it, and nothing trusts it.
- The hub renders with auth-web's `scene-render.ts` and the runtime auth-web
  ships. Its tests fake the renderer (`virtualRender`), except one that runs
  the real runtime when `public/frameos-wasm` is installed. A change to what
  a render is told (settings, state, events, size) is tested there.
- It renders on a verb, and on its interval only while somebody looks
  (`viewed_at`, `preview_watched_at`), never under the plan's floor. Keep
  both bounds: renders per day are what a virtual frame costs.
- The view link (`/v/{token}`) shows the picture and nothing else, and its
  token appears in no log and no audit row. Virtual frames are their own
  quota pool (`countFramesForAccount` leaves them out).
- Deliberately one-sided: assets and a color mode exist on the backend's
  virtual frame and not on the cloud's (yet); the plan gate and the hub
  device exist on the cloud alone. So does, by nature, a backend's virtual
  frame shown on a Samsung EMDX on the LAN (its `device`; the worker's
  `app/tasks/virtual_display.py` pushes each picture and tries again every
  minute while the display sleeps; `samsung_mdc.py` is the Linux driver's
  protocol, `drivers/samsungEmdx`: keep the two alike).

## The browser flasher: `cloud/docs/flasher.md`

- `flash.frameos.net` (GitHub #904) flashes an ESP32 with no account: a
  standalone frame (the S3 hardware presets, `?board=` links from
  frameos.net), a frame whose backend is on plain http (the backend's USB
  card opens it in a window and hands it the frame: the bridge,
  `frontend/src/utils/flasherBridge.ts`), or a setup file. It is
  cloud-frontend's second entry (`src/flasher`, `build.mjs`), served by
  auth-web's `app/flash` and host-routed like the playground
  (`surfaces.ts`, `FRAMEOS_FLASHER_APP_URL`); its host strips the cookie and
  serves no API but `GET /api/frames/firmware`, the store's public listing
  and covers, and `POST /api/flasher/events`, its anonymous counts
  (`flasherServesApi`; `cloud/docs/flasher.md` "What is counted": a new
  property goes on the route's list and on the privacy page too). FrameOS
  Cloud's own USB flashers (Add frame, a frame's USB update) send the same
  counts through `countFlashRun` (`utils/flasherEvents.ts`) with a `mode` of
  their own; a self-hosted backend's send none.
- **One engine**: `scenes/workspace/embeddedFlashRun.ts` (`flashAndSetUpBoard`,
  `updateBoardKeepingSettings`, `provisionOverUsb`) is what the backend's
  USB buttons and the flasher run. A fix to how a board is flashed goes
  there once. It and `embeddedFlashShared.tsx` import no workspace and no
  `framesModel` (they cost the page 5 MB): keep UI in its own file
  (`EmbeddedUsbConnectionButton.tsx`).
- **Every browser flasher checks every image against the release signature**
  before writing it (`releaseFirmware.ts`, `utils/releaseSigning.ts`; both
  planes' `/api/frames/firmware?platform=…&signature=1`, the trusted comment
  must name `frameos-<release>-<platform>.bin`). The flasher writes nothing
  unsigned; a plane's own flasher writes its `local-dev` build after saying
  so. A new way to get firmware bytes into a browser goes through a
  `FirmwareSource` that verifies.
- **The setup document** is backend `GET /api/frames/{id}/embedded/setup`:
  the provisioning plan plus `embedded_scenes_payload` (what the board's own
  pull gets: never the stored list as it is). The backend's own flasher takes
  its post-flash scenes from it too. A field added to it is read by
  `parseFrameSetupDocument` and pinned by `test_embedded_setup.py`. A setup
  never carries `cloud_url` / `claim_token`: a board joins the cloud from the
  cloud's flasher. Backend-only by nature (the cloud is always a secure page).

- **What a new frame starts with is asked twice, with one list**
  (`cloud-frontend/src/components/SceneChecklist.tsx`): the flasher's samples
  over the cable, and on the cloud's Add frame the store's scenes by id on the
  claim token (`scene_ids`, `starterScenes.ts`, installed by
  `frame-provisioning.ts` as the frame enrolls; docs/cloud-frames.md "A3").
  The sets ("Best for Sticky", "Real Applications") are one table for both,
  `flasher/scenePresets.ts` over `scenePicks.ts`: the cloud reads a set off
  it and looks each sample up in the store by its title
  (`components/starterPresets.ts`). A set is changed there, never in a list
  of the cloud's own.
- **One flasher at two addresses** (`cloud/docs/flasher.md` "Inside FrameOS
  Cloud"). `flash.frameos.net` is the page for anybody and has no session,
  because it takes jobs from pages it does not know (the bridge). `/flash` on
  the workspace's origin is the cloud's own copy, for someone signed in
  (`app/flash/route.ts` decides; the SPA's `flash` page,
  `scenes/cloud/CloudFlash.tsx`, draws the same form inside the workspace):
  it adds the frame to the account as it is flashed, the claim code made
  late (`BoardSetup.lateSettings`), and takes no bridge job. Keep the two
  apart: never give the flasher's host a route that writes with the session
  (a browser-made claim code enrolls its frame active, with the account's
  service keys), never put it in `getAppOrigins`, and never let the cloud's
  copy listen for a job. All the flasher's own host may know of an account is
  one yes or no (`GET /api/flasher/account`, readable by the flasher's origin
  alone), with which it sends a signed-in visitor to the cloud's copy. A
  frame for an account is sent no scenes over the cable: its picks ride the
  claim code as store ids.
- **A board that already runs FrameOS joins an account over USB with no
  flash** (the doc's "A board that already runs FrameOS"): Board tools on the
  cloud's copy reads `usb_api status`, `flasher/boardLink.ts` decides what
  the board is sent or why not (an account holds it, a backend holds it, the
  cloud would draw for it), and the firmware starts its link at `set
  cloud_url` + `set claim_token`. A change to what the console's status says
  of who holds a board, or to when the firmware uses a claim code, is a
  change to that table. Cloud-only by nature: a backend's USB card already
  sends a frame's settings without a flash.

## Upload to frame: `docs/upload-to-frame.md`

- **Upload to frame** is a scene (`repo/scenes/samples/Upload to frame`, one
  JSX app) and **upload.frameos.net** its relay (`cloud/apps/upload`, a third
  process on the cloud's host, no part of either control plane: a frame
  reaches it whoever manages it, so it is one-sided by nature, and the
  scene's Upload service field points at another). The frame shows a QR code
  and a six-letter code; a phone opens the page, sends files; the frame takes
  each a range at a time into a folder of its assets.
- **The relay keeps everything in its memory and nothing anywhere else**: no
  database, disk, object store or log of names, codes, tokens or addresses.
  A file is held until its frame settles it, 30 minutes at most. Never give
  it storage to "help" (the page and the privacy policy promise this, and
  nginx must not buffer bodies to disk: cloud/docs/deployment.md "Upload
  relay"). It restarts only when its bundle changed (`frameos-cloud-update`).
- Every limit (file size, kinds, queue, memory, wrong codes, per-address
  budgets) is the relay's model in `src/relay.ts` and `src/server.ts`, held by
  their tests; a new one goes there and in the doc's table. A file goes out
  as `application/octet-stream`, attachment, never as a page of the relay.
- The frame never takes the relay's word for a name, a folder or a kind: it
  cleans and checks them in `uploads.ts`. `test_upload_to_frame_scene.nim`
  plays the relay through the HTTP hook; a change to the wire changes the
  doc, both sides and that test together.

## Publishers: `cloud/docs/operational-runbooks.md` "Publisher Badges"

- A publisher's name links to `/publishers/<account id>` wherever the store
  names one (`PublisherName.tsx`, the scene page), with the badge an operator
  gave beside it. The kinds are one table, `frontend/src/utils/publisherBadge.ts`,
  read by every plane's tiles through the store index (`authorUrl`,
  `authorBadge`); a new kind is a row there. The page shows the name, the badge
  and what is public of their scenes, never an address or the account's age.

## The playground: `cloud/docs/playground.md`

- `playground.frameos.net` is a page of auth-web (`app/playground`,
  `src/lib/playground.ts`, host routing in `src/lib/surfaces.ts`): the
  release-pinned wasm runtime the size of the window, windowed, with the
  repo's sample and gallery scenes on the Windows 98 desktop and the Scene
  store. It ships with every cloud deploy, a release's new runtime included;
  there is no deploy of its own. A new sample is in it unless it needs a key
  or a Pi (`excludedTemplates` in `scripts/build-playground-scenes.mjs`).
  It is no app origin: only the store's preview proxy accepts it. Never
  return a rewrite from `proxy.ts`: behind nginx Next takes it for another
  server and sends it back through the routing (the playground root's loop,
  2026-11-16); mark the request and rewrite in `next.config.ts`.

## Paid plans: `cloud/docs/billing.md`

- Cloud-only by nature. Sold through **Stripe** (`src/lib/stripe.ts` the
  API, `src/lib/billing-provider.ts` the mapping). Stripe is not a merchant
  of record: Raaven BV sells, Stripe Tax adds the VAT, and the ledger books
  it as owed (`liability:sales_tax`) and Stripe's fee as a cost
  (`expense:psp_fees`, converted from the euro balance at Stripe's rate). A
  Creem adapter was built and removed on 2026-11-07 after Creem's review
  demanded its moderation API on prompts that reach the on-device image
  app; don't bring a merchant of record back without reading that history.
- **A webhook is a nudge**: every subscription, invoice, refund and dispute
  it names is read back in the pinned API version (`stripeApiVersion`),
  never taken from the payload, which is rendered in the endpoint's version.
  A Stripe call goes through `stripe.ts`; the integration suite's stand-in
  (`src/test/stripe-fake.ts`, a real HTTP server) refuses parameters it
  does not know, so a new call or parameter needs it taught there too.
- **A plan lists only what exists.** The catalog
  (`cloud/apps/auth-web/src/lib/plan-catalog.ts`) names unbuilt features and
  limits in `plannedFeatures` / `plannedLimits`: the plan cards mark them
  "planned" and a plan's row does not grant them. Take a name off those
  lists in the change that ships the feature, never before. The public
  price list is frameos.net/pricing (`content/docs/pricing.mdx` in
  `frameos-docs`, numbers repeated by hand); the cloud's `/pricing` only
  redirects, to the usage page when signed in.
- **An account's plan changes only on what Stripe says**, through
  `applySubscription`, which is idempotent; the ledger side is
  `packages/ledger/src/provider-subscriptions.ts`, where the provider owns
  the clock and the nightly cycle skips `subscriptions.provider` rows.
  Changes are worked out from the plan paid for, never Stripe's current
  price. Test-mode payments never post to the ledger. Every change of plan
  is a `cloud plan …` PostHog event (`plan-notifications.ts`, posted to the
  Discord reports channel by the "Cloud plans" workflow), sent by the write
  that made the change (a payment applied, a status moved by
  compare-and-set), never from a before-and-after read: the checkout
  return and the webhooks race. A change to the flow
  is run against Stripe's test mode before it ships (the doc's checklist
  and its last results). Live mode sells to superadmins only until
  `STRIPE_CHECKOUT_OPEN=1` (`checkoutOpenTo`): a real payment is made and
  refunded first.
- **AI past the free allowance is a paid plan's** (the doc's "AI credit"):
  the allowance, then a balance paid in advance, then credit the customer
  turned on, up to one daily and one unpaid limit for every plan, charged
  with the renewal or when the plan ends. Money for it moves through
  `src/lib/ai-billing.ts` alone, one `ai_settlements` row an invoice; a
  balance grows by the payment less Stripe's actual fee. Superadmins only
  until `AI_CREDIT_OPEN=1`; a change to what is charged changes the terms
  and the refund policy with it.

## The cloud's legal pages are promises: `cloud/docs/records-of-processing.md`

- Cloud-only by nature. The privacy page's provider table is
  `getProcessors()` in `cloud/apps/auth-web/src/lib/legal.ts`, and
  `records-of-processing.md` is the same list as the GDPR art. 30 record. A
  change to what the cloud collects, who receives it or how long it is kept
  changes all three, with the page's `lastUpdated`: **new data to a provider
  already listed is a change to its row** (the Cloudflare row said "no
  account data" while R2 held every photo; the OpenAI row had no voice
  recordings; found 2026-12). A row that depends on a setting follows the
  setting (Microsoft with `PHOTODNA_SUBSCRIPTION_KEY`).
- **A notice to the operator names nobody.** The server-side PostHog
  events (`cloud/docs/deployment.md` "Operational Notifications") reach
  Discord, which is no processor: no name and no email address goes into
  one, whatever the cookie banner was answered (`signup-notifications.ts`,
  the scene report route). `admin_url` is how an operator finds out who.
  The one exception is public already: #new-scenes names a public scene's
  publisher as its store page does, escaped for Discord
  (`activity-notifications.ts` `scenePublishedSummary`).
- What a deleted account leaves behind is listed on the privacy page and
  nothing else may stay: a new table that keeps a person's address or IP
  past `ON DELETE SET NULL` gets a retention in `scripts/db-cleanup.sh` and
  a line there.
- The store's moderation mail (`moderation-notices.ts`: the statement of
  reasons on a pull, the decision to a reporter) and the plan's withdrawal
  function (`plan-withdrawal.ts`, the "Withdraw from contract" button) are
  legal duties, not conveniences: the Digital Services Act and the Consumer
  Rights Directive fix what they say and how they are labelled, so change
  their words with `cloud/docs/operational-runbooks.md` and the terms.

## Top-level layout
- `backend/` – Python FastAPI application that exposes REST/WS APIs, schedules background jobs, and manages persistence via SQLAlchemy. Includes Alembic migrations, ARQ worker tasks, and pytest suites. 【F:backend/app/fastapi.py†L1-L101】【F:backend/app/tasks/worker.py†L1-L64】【F:backend/app/models/user.py†L1-L16】
- `frontend/` – React + TypeScript single-page application built with esbuild, Tailwind, and kea state management. Compiled assets live in `frontend/dist` and are served by the backend when present. 【F:frontend/package.json†L1-L66】【F:backend/app/fastapi.py†L38-L86】
- `frameos/` – Nim-based runtime for devices, containing system drivers, Nim app definitions, and assets compiled into the on-device application. Nim apps live in `src/apps`; repo-provided JavaScript app templates live outside the runtime under `repo/apps/<folder>/<app>`, the folder naming what the app returns (`image`, `text`, `json`, `logic`). Entry point `src/frameos.nim` is a small CLI (see "Device runtime" below); `make build` writes the binary to the gitignored `frameos/build/frameos`.
- `e2e/` – The end-to-end suites: the scene-renderer snapshot harness (`e2e/run`, `e2e/snapshots`), the Playwright frontend suite (`e2e/frontend-visual`, incl. the cloud `/frames` specs) and the opt-in real-SSH deploy test (`e2e/deploy`). `e2e/README.md` describes each, how CI runs them and which snapshots CI commits itself.
- `embedded/` – The ESP32 firmware (`embedded/esp32`, ESP-IDF + the Nim runtime compiled to C) and the Pico W / Pico 2 W thin client (`embedded/pico`, pico-sdk C; Pimoroni Inky Frames). Neither control plane builds firmware: both flash signed release images (a Pico's is a `.uf2` dragged onto the BOOTSEL drive, then provisioned over the same `usb_api` console as an ESP32). The Pico is a thin client by hardware — its PSRAM cannot be memory-mapped — so a plane renders for it. Both planes render for it: a Pico links to a backend over HTTP, or to FrameOS Cloud by the contract's `pico` profile (`embedded/pico/README.md` "FrameOS Cloud": enrollment, the render pull, the management WebSocket as a check-in; set up from the cloud's Add frame panel, `cloud-frontend/src/components/PicoCloudSetup.tsx`). Its firmware is never updated over the air, and the cloud link is owed a run on a board (`docs/embedded-todo.md`). The IDF-free ESP32 modules have host tests (`embedded/esp32/main/tests`, see that README's Layout); the Pico's SDK-free modules have theirs in `embedded/pico/tests` (`make -C embedded/pico/tests`). The ESP32-S31 (the Espressif ESP-Mosaico, image `esp32-s31-generic`) is the one chip on ESP-IDF 6.1.1, a preview target built in Espressif's own image with a component lock of its own (README "Toolchain"), and its USB-C is the chip's OTG port: FrameOS's console and the ROM's download mode are two USB devices, so every browser flasher asks for the port again at each change (`s31DownloadPort.ts`, `askForPortAgain`, `PortAgainPrompt.tsx`). `'esp32-s31'` starts with `'esp32-s3'`: tell chips apart with `releaseChip` / `releasePlatformChip`, never a prefix.
- `android-frame/` – The Android frame: an app (`net.frameos.frame`, "FrameOS Frame"; "FrameOS" alone is the phone app's, `android/`) that runs the bionic FrameOS runtime as its child and is the panel, touch and accelerometer for it (`docs/android-frame.md`). Every release publishes one APK per ABI (`ci-build.sh`, the release's `build-android-frame` job) and builds Google Play's App Bundle from the same runtimes (`build-android-bundle`: signed with the upload key, a workflow artifact the owner uploads, `continue-on-error` so Play never holds a release; docs "Google Play"); its runtime is the Linux one built for `--os:android`, so frame-facing work reaches it with no plane of its own. A new FrameOS is a new APK: neither plane offers it an update (`isAndroidFrame`); the release's APK updates itself from its settings, asking the runtime inside it which release is next (`upgrade --check`), and that code and its permission stay out of Play's bundle (`github/` and `play/`, docs "Updating itself"). A backend reaches it over its admin API alone, though its row says `rpios` (`frame_has_shell_access`, `is_android_frame`), and never writes its `rotate`, which is the app's. Its first start is the app's too ("The first start" there): the store's scenes to tick and Link to cloud, through the runtime's admin API, with `SceneStore.java`'s starters the flasher's (`starterScenes.ts`).
- `ios/`, `android/` – The native phone apps (SwiftUI; Kotlin and Compose) for both control planes; `docs/mobile-apps.md` is how they stay in step with the SPA, `ios/README.md` and `android/README.md` how to build them. Every release attaches the Android app's APK (`frameos-<version>-app.apk`, the release's `build-android-app` job, signed in `github-release` with the app's own key, never the Android frame's) and keeps its Play App Bundle as a workflow artifact (`build-android-app-bundle`, `continue-on-error`): `docs/android-play.md`, as `docs/ios-app-store.md` is the iOS app's.
- `cloud/` – FrameOS Cloud: the hosted service (Next.js + Drizzle/Postgres) behind `cloud.frameos.net` and `scenes.frameos.net` (legacy `account.frameos.net` redirects) — accounts, device/backend linking, and the scene store — plus the frame hub (`apps/frame-hub`) and the upload relay behind `upload.frameos.net` (`apps/upload`, docs/upload-to-frame.md). Part of the monorepo's single pnpm workspace (one root lockfile, Turborepo builds); run pnpm commands from `cloud/`, see `cloud/README.md` and `cloud/docs/cloud-frames.md`. CI runs via `.github/workflows/cloud-ci.yml`.
- Supporting files at the root include the Docker configuration (`Dockerfile`, `docker-compose.yml`, `docker-entrypoint.sh`), the install/setup scripts under `scripts/`, and the version metadata (`versions.json`, `project-folders.json`, `buildroot-images.json`, `cross-toolchain-images.json`) for packaging and deployment. There is no Procfile any more.

## Backend notes
- Environment configuration uses `Config` classes driven by env vars such as `SECRET_KEY`, `DATABASE_URL`, `REDIS_URL`, `HASSIO_RUN_MODE`, and debug/test toggles. During development (`DEBUG=1`) it autogenerates a `.env` with a fallback `SECRET_KEY`. 【F:backend/app/config.py†L1-L86】
- FastAPI application wiring (in `app/fastapi.py`):
  - Registers gzip middleware, websocket routers, and routes grouped by auth level (`api_public`, `api_open`, `api_user`, `api_project` — see `backend/app/api/__init__.py` for what each means with and without Home Assistant ingress).
  - Serves compiled frontend assets (or source HTML during tests) unless running in Home Assistant public ingress mode.
  - Initializes a shared `httpx.AsyncClient`, Redis listener, and PostHog analytics integration during startup.
  - Custom exception handlers degrade gracefully to JSON for API calls and reuse the SPA shell for 404/validation errors in non-test scenarios. 【F:backend/app/fastapi.py†L1-L112】
- Persistence uses SQLAlchemy ORM models (e.g., `User` with hashed passwords) and Alembic migrations (see `migrations/`). Session factory exposed from `app/database.py`. 【F:backend/app/models/user.py†L1-L16】
- Background jobs run through `arq` with Redis: worker defined in `app/tasks/worker.py` loads tasks for deploying/resetting frames, building SD images, and controlling agents. Startup hooks share HTTP, Redis, and DB clients. Run via `arq app.tasks.worker.WorkerSettings`. 【F:backend/app/tasks/worker.py†L1-L64】
- API tokens (`app/models/api_token.py`, `fb_api_…` / read-only `fb_apiro_…`) are accepted by `get_current_user` wherever a login JWT is; the MCP server at `POST /api/mcp` (`app/api/mcp.py`, `app/mcp/`) wraps the backend's own routes in-process over ASGI — a new tool is one HTTP call to an existing route, never new behaviour (the photos tools' URL download and scene install are the two noted exceptions in `docs/mcp.md`), and one that changes a physical frame takes `confirm` (the gated list is pinned by `test_mcp.py`). A string argument that lands in a route path goes through `segment()` (`app/mcp/client.py`) and carries a `pattern`: httpx normalizes `..`, so a free string could name another route. The client refuses a path with a dot segment or a query whatever a tool did, and `test_mcp.py` reads the tools for an unquoted one. `docs/mcp.md` is the contract; the cloud's `cloud/packages/mcp` is the sibling to keep tool names in step with.
- **A frame's backend address is three fields and one reading: `docs/server-address-fixtures.json`.** `server_host` is a bare host, `server_port` the port, `server_scheme` `http` | `https` (frame.json `serverHost` / `serverPort` / `serverScheme`; the ESP32 keeps the one URL they make). The scheme is stated by every writer and never guessed from the port once stated; the ONE seed for a row or frame.json from before 2026.9.13 is "a port ending in 443 is https" (`scheme_from_port`, `serverSchemeFromPort`). Wherever an address is TYPED (the add-frame and adopt forms, the frame settings' host field, the Wi-Fi portal, the device's own frame API, frame.json on load) it is split by the same parser — `app/utils/server_address.py`, `types.nim` `splitServerAddress`, `utils/backendAddress.ts` `splitServerAddress` — and what it says (`https://host:8443`) lands in the scheme and port fields and wins over them; the three fixture runners pin the parsers. A URL for the device comes from `server_base_url(frame)`; do not rebuild `scheme://host:port` by hand, and never add a fourth port rule.
- **Fetching a URL a user or a page supplied, on either plane: the check goes in the connect.** Checking a name and letting the HTTP client resolve it again is a DNS-rebinding hole (the second answer can be private). Backend: an `httpx.AsyncClient(transport=guarded_transport(...))` (`app/utils/network.py`), with the same policy as the route's up-front `assert_url_target_allowed`. Cloud: `guardedFetch` / `pinnedFetch` (`cloud/apps/auth-web/src/lib/ssrf.ts`, undici with a guarded `lookup`). The child-process fetchers (`scene-render.ts`, `backend/tools/embedded_wasm_render.mjs`) put the check in the socket's `lookup` via `node:http`.
- Tests rely on pytest + pytest-asyncio fixtures defined in `app/conftest.py`; there is broad coverage across API, websocket, and model layers under `app/api/tests` and `app/models/tests`. 【F:backend/app/conftest.py†L1-L65】【F:backend/app/api/tests/test_frames.py†L1-L183】
- Common local workflows:
  - Install dependencies: `pip install -r requirements.txt`. The lock carries a `--hash` for every file and is a *universal* resolution (it is compiled on macOS and installed on Linux); CI and the Docker image install it with `--require-hashes`. Regenerate it ONLY with `backend/bin/compile-requirements` (`--upgrade-package <name>` to bump one package) — a plain `pip-compile` drops the hashes and the Linux-only packages, and every CI install fails. After it, refresh `tools/buildroot-images/requirements-upload.txt` (recipe in its `.in`).
  - Run the web server: `uvicorn app.fastapi:app --reload` (ensuring `frontend/dist` exists or `TEST=1` to use source HTML).
  - Start worker: `arq app.tasks.worker.WorkerSettings`.
  - Execute tests: `pytest` (optionally via `backend/bin/tests` helper). 【F:backend/bin/tests†L1-L3】

## Frontend notes
- Built as an ESM React app with TypeScript; kea manages state and type generation (`kea-typegen`).
- Build pipeline orchestrated by `build.mjs` using esbuild, with Tailwind/PostCSS for styling and optional bundle analysis via `vite-bundle-visualizer`.
- Development: `pnpm install` followed by `pnpm --dir frontend run dev` (spawns kea typegen watch and esbuild dev build concurrently).
- Repo-level local development runner: `pnpm dev` starts `mprocs` (`mprocs.yaml` is the process list). Panes that autostart: `backend` (FastAPI, `DEBUG=1`), `worker` (ARQ), `vite` and `kea` (the main frontend's dev server and its typegen watcher), `editor` (the embedded editor bundle `frontend/dist-editor`, rebuilt on change for the local scenes page's iframe), `redis`, `postgres` (the Flox-provided Postgres on port 55432, via `cloud/scripts/db-run.sh`) and `wasm` — which runs `frameos/tools/build_wasm_watch.sh`: `build_wasm.sh` (a Nim → emscripten build of the interpreted-scene runtime, for the browser preview and for every frame the backend renders: thin clients, boards set to render on the server, virtual frames) on every `pnpm dev`, and again whenever the runtime's sources change, so a merge does not leave the backend drawing with an older runtime. Panes that do not autostart (select them in mprocs): `frameos` (`make` in `frameos/`, the native runtime), `cloud` (the FrameOS Cloud Next.js dev server; it first runs `cloud/scripts/db-setup.sh` to apply migrations), `cloud-hub` (the frame hub, `pnpm run dev:hub` in `cloud/`), `playground` (the playground, `cloud/docs/playground.md`, on the runtime the `wasm` pane builds, installed again after each rebuild: the cloud's dev server, so start it instead of `cloud`; it prints the address, `http://localhost:3000/playground`), `backend-docker` (`scripts/backend-docker.sh`, which persists a generated Docker `SECRET_KEY` in the gitignored `.env.docker.local`) and `migrate` (alembic upgrade for the backend). There is no pane for the on-frame admin frontend; run `pnpm dev:frame-frontend` (its watcher in `frameos/frontend`) by hand when working on it.
- Production build: `pnpm --dir frontend run build` which chains kea codegen, schema generation (`ts-json-schema-generator`), TypeScript type-checking, and final bundling to `dist/`. 【F:frontend/package.json†L6-L66】
- The published `frameos-editor` package has its own `editor` component hash/version in `versions.json`; `project-folders.json` includes shared frontend sources so frontend-only editor changes receive a new npm version during release.
- Output folder is consumed by the backend’s static file mounts; ensure `frontend/dist` exists (e.g., via `pnpm --dir frontend run build`) before running the Python app outside of test mode. 【F:backend/app/fastapi.py†L38-L86】
- UI copy follows `docs/ui-vocabulary.md`: scenes are **pushed**, settings and FrameOS **deployed**, a show-for-now is a **preview**, a scene going on the list is **installed**. `frame-vocabulary.test.ts` (cloud shared-spa) scans `frontend/src` for the banned words; a new verb goes in the doc first.
- **One scene workspace, both planes: `frontend/src/sceneWorkspace/`.** The scene store's page (scenes.frameos.net/s/…): the bar (Back, Editor · AI · Preview, the name, the actions), the panels as resizable columns, the AI assistant (`SceneAiPanel`), the live preview (`SceneLivePreview`) and their libs. It lives in the shared frontend, moved there from `cloud/apps/auth-web` (which imports it back; `SceneEditorModal.tsx` keeps what is the store's: versions, install, fork, save). What differs per plane is passed in or set once: the editor column (`Editor`: the store's `frameos-editor/react`, a frame's `FrameSceneEditorColumn` over the real `frameLogic`, a saved scene's editor bundle in an iframe; each is `SceneEditorBody`, the file tree on the left), the bar's actions, and the routes (`lib/host.ts`: fetch, AI chat, settings, preview proxy, analytics). Its CSS is `sceneWorkspace.css` (the cloud's layout imports it after `globals.css`); the SPA adds `sceneWorkspaceSpa.css`, the cloud's palette and primitives scoped under `.frameos-scene-workspace`. A frame's scene page (`/scenes/:frameId/:sceneId`, `SceneEditorPage`, on both planes) is that workspace over one scene: Save and Save & push, no versions, no Install. A backend's saved scene (`/scenes/local/<id>/edit`, `LocalSceneEditor`) too, its editor column the editor bundle `frontend/dist-editor` served by the backend at `/frameos-editor/` (in dev `pnpm dev`'s `editor` pane rebuilds it on change, `node build.mjs --dev --editor`, and Vite proxies the path), saved with `PATCH /api/templates/<id>` (`name`, `description`, `scenes`; layouts checked as on every save). **Every way into editing a scene opens one of these three pages**: a frame scene's Edit (tile menu, drawer, the frames home, the Installed library, the chat's links, an install, a new blank scene), a saved scene's tile and Edit (the library, the home page, the Add scene drawer), a store scene's page. Do not add another editor surface or a modal that edits a scene's graph. The workspace's preview imports `frameos-wasm`; the SPA builds (frontend, cloud-frontend, the on-frame admin) take it from `frameos/wasm/src` through `paths` in their tsconfig (and an alias in `frontend/vite.config.ts`), so no package build runs first; auth-web resolves the built package. A change to the workspace is a change to both planes: run the cloud's tests (`SceneEditorModal.test.tsx`, `SceneAiPanel.test.tsx`, `SceneLivePreview.test.tsx`) as well as the SPA's checks.
- ALWAYS prefer writing frontend business logic in kea logic files over using effects like `useState` or `useEffect`.
- This includes small functions and callbacks inside components. Prefer to keep as much code as possible in logic files, treating React as a templating layer.
- When adding a frame model key that is tracked for deploy changes in `frontend/src/scenes/frame/frameLogic.ts`, also add a marker to `FRAME_KEY_INTRODUCED_FRAMEOS_VERSION`. For unreleased work, use the next patch after the current `versions.json` FrameOS base version.

## Device runtime (Nim) notes
- **HARD RULE — no image proxies for frames, EVER.** Frames download and render
  images directly from their sources; never route a frame's image fetches
  through the backend (or any other middleman) to resize or fetch on its
  behalf, and don't paper over device limits with host-side resize params
  either. When a source serves images too large for a device, THE fix is
  better on-device streaming decode (incremental inflate, row-by-row
  unfilter/scale into the target — a multi-MB PNG should need its compressed
  body plus a few rows, not a full-resolution RGBA buffer). Proxies are fine
  for in-browser previews only. Proxying has been implemented and reverted
  before — do not implement it again.
- **Refs do not cross threads.** The frame's web server runs up to four mummy
  worker threads next to the runner, the logger, the hub client and the
  scheduler, and ORC refcounts are not atomic: a `ref` (JsonNode, FrameConfig,
  StateField, ExportedScene, Logger…) that two threads hold is freed under one
  of them sooner or later, and a type with closures also lands in the wrong
  thread's cycle roots. This has crashed frames twice (the auth cache,
  2026-09-06; `getLastPublicState`, found 2026-09-19 — four threads segfault
  in a second). A global that crosses threads holds VALUES (strings, plain
  objects) or is only read under the lock that writes it; hand out copies;
  never write `let x = globalFrameConfig` (or `.settings`, `.network`, …) on
  a worker — use `liveConfigValue(field)` (`server/state.nim`) for one string
  or number, `requestFrameConfig()` / `readConfig()` for a private config,
  `getLastPublicSceneState()` / `publicStateFieldsCopy()` for scene state. A
  thread that lives long keeps its own copy and refreshes it when
  `currentFrameConfigGeneration()` moves (the hub client does). A `Channel` MOVES its message under ORC, so `sendEvent` copies the
  payload; `sendEventOwned(name, move(payload))` is for a fresh parse too big
  to copy. New shared state gets a four-thread test built with
  `-d:useMalloc` (`test_public_state_threads.nim` is the template).
  A ref type that is handed between threads by design (the scene registry's
  `ExportedScene`: built on the main thread at boot, let go on the runner's
  after a reload) is `{.acyclic.}`: ORC files a cyclic ref's cycle candidates
  per thread, and one filed by one thread and destroyed on another corrupts
  both lists (`test_scene_registry_threads.nim`; a Pi's SIGSEGV after its
  second settings push, 2026-11-24).
  A proc that can run on more than one thread takes the config it reads as
  an argument (the portal's `startAp`, `attemptConnect`): the caller hands in
  the runtime's own on the runtime's thread and a `portalRequestConfig` /
  `requestFrameConfig()` anywhere else, and a thread it spawns gets values.
- `frameos/src` houses the on-device runtime written in Nim with asyncdispatch (`frameos/frameos` and `frameos/build` are untracked build outputs, not sources).
- **pixie is in the tree** (`frameos/pixie`, a squashed subtree of the FrameOS fork since 2026-11-07; `config.nims` puts its `src/` on the path, `FRAMEOS_PIXIE_PATH` points at another checkout). A change to the rasterizer, the SVG reader or the codecs is an ordinary change here: run `make test-pixie` (its own image tests) next to the FrameOS tests. A change to a decoder, a font reader or the inflater also gets `make fuzz-pixie` (every fuzzer in `pixie/tests` with the checks a release turns off left on, under AddressSanitizer; the **pixie fuzzers** workflow runs it on such a change and nightly): a fuzzer's open finding is fenced off in the open (`tools/run_pixie_fuzzers.sh`), and the fix takes the fence away. Interactive render performance is `docs/perf-todo.md`; the device's `set debug 1` puts a per-phase split on every render line (`frameos/render_probe.nim`).
- **A photo's EXIF is read in C**, one file for every host
  (`frameos/src/frameos/utils/fos_exif.c`; `utils/exif.nim` makes the JSON
  and the summary of what it found): bytes the frame did not make, so one
  function (`number`) reads the block and refuses what is not all inside it,
  and nothing else does. It copies nothing: a text is handed back where it
  lies in the bytes, which the caller keeps alive. A new field is a key in
  `fos_exif.h` (among its kind: text, whole number, number), its name in
  `ExifKeys` and a case in `test_exif.nim`. Its fuzzer is
  `utils/tests/fuzz_fos_exif.c` (no second reader: blocks made right and
  wrong, each in an allocation of exactly its size, every text and number
  held to its block), which the backend suite builds under AddressSanitizer
  and UBSan and runs for seconds (`test_fos_exif_fuzz.py`): after a change
  to the reading, run it for longer by hand, and give a new way to read the
  bytes a block that reaches it.
- **No app names a system package.** A config.json has no `apt` field (removed 2026-12-27) and gets none back: a scene that needs a Linux tool runs on one kind of frame alone, and the install runs as root. The one program scenes lean on is ffmpeg, through `frameos.video` / `frameos.audio` and the RTSP Snapshot app: Buildroot images have it, and on Raspberry Pi OS the backend installs it when a scene needs it (`scenes_use_ffmpeg`: a full deploy, a fast one and the install script).
- Entry point `src/frameos.nim` is the runtime's CLI, not a bare `waitFor startFrameOS()`: `start` (the default, also for any unrecognised `--flag`) runs `startFrameOS()` in a retry loop with the boot guard; `version` / `--version` / `-v` prints the compiled version and exits — it used to fall through to `start` and boot a second runtime next to the service, which is how release 9.2 shipped a 9.1 runtime, so keep that branch first; `check` verifies the binary starts; `setup` (`--with-setup=/boot/frameos-setup.json[.gz]`, `--reboot-if-required`) runs first-boot device setup; `driver-setup` and `set-display` (`--device`, `--width`, `--height`, `--rotate`, `--vcom`, `--upload-url`) patch and apply the display; `upgrade` (`--dry-run`, `--no-reboot`) pulls the latest GitHub release; `privileged-worker` is the root side of the privileged door on Buildroot frames; `net-guard` runs a program held to the frame's Local network access (the runtime starts ffmpeg through itself with it, `frameos/net_guard.nim`); `help` lists them. Drivers, system integrations, and Nim app implementations live in nested directories (`src/apps`, `src/drivers`, `src/system`, `src/frameos`); JavaScript example app sources/configs live under `repo/apps/<folder>/<app>`.
- JavaScript repo apps under `repo/apps/<image|text|json|logic>/<app>` are catalog templates for custom code apps; a scene copies one into its own `apps` map, with `origin` naming the template (until 2026.10.13 they all sat under `repo/apps/code`, and readers match an old origin by the app's name). Do not generate or commit Nim wrappers inside `repo/apps`.
- **A repo scene's apps are files: `repo/README.md`.** Under `repo/scenes` (and the playground's `playground-scenes`) a template's `scenes.json` names each file of an app by its path (`"app.ts": "./iCal to Events JSON/app.ts"`, a folder per app named as the editor shows it), never its text: edit the file, and add a line for a new one. A frame, both planes and the store only ever see the packed scene, so whatever reads a repo `scenes.json` goes through the packer of its language (`frameos/tools/repo_scenes.py`, `frontend/scripts/repoScenes.mjs`, the tests' `repo_scenes.nim`), never its own parse. A scene from an editor or a zip goes in with `repo_scenes.py unpack`, one to upload by hand comes out with `pack`. Packing is exact to the byte because a bundled scene's version is a hash of it: a packer that writes it another way offers everybody an update of nothing.
- `frameos/Makefile` is the build entry: `make build` (driver sources → shared driver libraries → assets → `nim c src/frameos.nim` into `build/frameos`), `make run`, `make test` (`nimble test`), `make test-shard SHARD=n` (what CI's "FrameOS Nim Tests" shards run, via `tools/run_test_shard.sh`), `make release-<target>` / `make release-all` (`backend/bin/cross release`, the Docker cross-toolchain builds of the release; there is no per-frame build any more). `frameos.nimble` holds the dependencies and the `build_quickjs` task; `nimble build` itself can crash the compiler on macOS, so prefer `make build` / `nim c` directly. `nimble.lock` is the truth for package versions (bump a pin in `frameos.nimble` with it); the gitignored `nimble.paths` is `nimble setup`'s copy of it, `config.nims` refuses one older than the lock, and `python3 tools/nimble_paths.py` refreshes it (the Makefile, `build_wasm.sh` and the ESP32's `build_nim.sh` run it first).
- **Nim test cost is compile cost.** Every test file is its own binary and compiles most of the tree (a server or interpreter test is ~6 s of Nim frontend plus 300 C files; the 45 MB `src/assets/repo_scenes.nim` string-literal module is NOT the problem, it compiles in under 2 s). `config.nims` builds `-d:testing` binaries with `--opt:none`, which halves a cold C compile; CI's warm nimcache skips gcc entirely, so what you can still make slower is the frontend (imports) and the run. A test must never wait out a real runtime interval: stub the hook instead (`setMetricsHooksForTest(sleepHook = …)`, the chromium app's `chromiumSettleHook` is already a no-op under `-d:testing`, `RunnerThread.stopMessageLoop` ends `startMessageLoop` instead of letting `maxIterations` run out at 200 ms a pass). Before that, three tests were 140 s of the suite's 240 s of run time (2026-10-11).
- **A test binary runs no setup command.** `runSetupCommand` and its siblings (`frameos/device_setup.nim`: `timedatectl`, `mount`, `systemctl`, each with `sudo -n` in front where the runtime is not root) refuse under `-d:testing` unless the test set a runner (`setSetupCommandRunnerForTest`) or is about a real command and asks (`runSetupCommandsForRealInTest`, on a script of the test's own). `test_cloud_contract.nim` replaying a time zone set a developer's machine to it, twice (2026-12-30): passwordless sudo is common on a dev box. A new way for the runtime to run a system command gets the same default.

## The hardware bench: `.claude/skills/frame-bench/SKILL.md`

- `tools/frame-bench/bench.py` benches every frame on the machine's USB
  (ESP32 boards and Pico thin clients attached to a local backend): every
  scene, the desktop layouts with windows open, input, switch storms, a memory
  soak, a hanging backend, reboots and server rendering. It reports crashes,
  OOMs, watchdogs, slow paths (an LCD that stops drawing in place, a switch
  that waits on a backend round trip) and regressions against an earlier run
  (`--baseline`). Run it after a firmware change that touches rendering,
  scenes, layouts or the backend link, on the frames attached.
- It holds every serial port open with pyserial's defaults: a CH340 board
  resets when DTR and RTS flip one at a time, so never set them by hand.
- **The boards are shared between sessions: book one before you touch it**
  (its console, a flash, a push, a bench): `tools/frame-bench/boards.py book
  <board> --who "<your session> (...)" --for "..."`, release it when done, and
  never use one someone else holds (`~/.frameos-bench/BOOKINGS.md`; the
  skill's "Booking a board"). `bench.py run` and the flashing scripts book,
  wait and skip by it.
- **How scenes look and behave on each board, without the boards:**
  `tools/ux-bench` (its README) runs every sample in the wasm runtime as each
  bench board's runtime runs (size, rotation, panel format, round glass,
  keys, event map, touch, memory ceiling), presses and holds every key,
  swipes every edge, taps what the press map says takes a tap, scrolls, and
  holds the outcomes to the board's event map; contact sheets per panel for
  the eye. Run it after a change to samples, layouts, the built-in scenes,
  render scale or input; `device_ux.py` checks swipes and keys on real boards.

## End-to-end tooling
- `e2e/README.md` is the map of every end-to-end suite: the scene-renderer snapshot harness (`e2e/run`, `makescenes.py`, `makesnapshots.py`, baselines in `e2e/snapshots`; `./run dataGradient` renders one scene), the Playwright frontend + cloud-workspace suite (`e2e/frontend-visual`), the opt-in real-SSH deploy test (`e2e/deploy`) and the Docker/ESP32 image jobs. It also carries the local-run recipes (port overrides, `FRONTEND_VISUAL_MAX_DIFF=1`, why a reused server drifts).
- CI spends no money: the repository is public, so GitHub-hosted runners and GHCR are free, and the compute-heavy jobs run on the self-hosted pool (`tools/gha-runners/README.md`). Container images build with buildx against registry layer caches under `ghcr.io/frameos/frameos-build-cache` (`esp32-ci`, written by `e2e-docker.yml` on pushes to main and read by every other build of that target; `runtime-<arch>`, per release). A new image build in a workflow reads one of those caches or adds a tag there — never a paid builder (Depot was removed 2026-11), and never QEMU for the runtime image: build each platform natively (epyc-8 / `ubuntu-24.04-arm`) and merge by digest, as `build-runtime-image` + `push-multiarch` do.
- Nothing downloads from nim-lang.org (it was down for hours on 2026-12-25 and failed every PR): CI's Nim is the prebuilt one on archive.frameos.net, through `.github/actions/setup-nim` and pinned in `.github/nim-prebuilt.sha256`, whose header is the recipe for a new version. A job that needs Nim uses that action, never `setup-nim-action` or choosenim.
- Do not run frontend visual regression tests (`e2e/frontend-visual`, Playwright screenshots, or snapshot updates) during normal iteration. Only run them when the user explicitly asks for visual tests or asks to commit changes.
- Never commit visual regression snapshot updates produced by a backend/frontend stack running locally. Local macOS font rendering and browser rasterization differ from CI's Linux environment, so CI is the source of truth for both snapshot sets: same-repo pull requests run with `--update-snapshots` and the "Commit Visual Regression Snapshots" / "Commit Frontend Visual Snapshots" jobs push the result to the PR branch as "FrameOS Bot" (so `git pull --rebase` before pushing again). A visual job that fails on CI is therefore never a pixel diff — read the log for the frontend-error assertion or the failing `prepare` step.

## Deployment & operations
- Docker support: top-level `docker-compose.yml` builds the full stack (backend plus dependencies) exposing port 8989 and persisting SQLite DB under a named volume. SQLite is the self-hosted backend's only supported database: `DATABASE_URL` is settable because the backend uses SQLAlchemy, but no other engine is tested and no other driver ships. (The cloud's Postgres is a separate stack under `cloud/`.) Backend Postgres support was briefly documented in September 2026 and withdrawn — do not re-add it without someone who actually needs it.
- The root `Dockerfile` is multi-stage: `runtime` is the published backend image (`docker build --target runtime -t frameos .`, what `README.md` and CI's "Build Docker Image" job build), `esp32-ci` is the ESP-IDF + Nim toolchain image the ESP32 firmware job builds in, and `app-builder` / `nim-toolchain` / `python-deps` are its intermediate stages. The plain runtime container is all a normal install needs; the Docker socket + `--privileged` variant in `README.md` only hands the backend a local build environment (SD images, FrameOS Remote's source fallback). Compiled scenes and the per-frame source build were removed in 2026.12.0 (`docs/nim-to-js-conversion.md` is the way across): a deploy installs a release binary and its driver libraries, nothing else, and nothing compiles Nim on a user's behalf. Watchtower example commands in `README.md` show daily update flows.
- Environment variables documented in backend config govern integration with Home Assistant (HASSIO), Redis, PostHog analytics, and secret management. 【F:README.md†L24-L71】【F:backend/app/config.py†L1-L86】

## Getting started quickly
1. Install JS deps once from the repo root (`pnpm install`) and build the frontend (`pnpm --dir frontend run build`).
2. Install backend deps (`cd backend && pip install -r requirements.txt`).
3. Launch the local development stack with `pnpm dev`, or run the API (`uvicorn app.fastapi:app --reload`) and background worker (`arq app.tasks.worker.WorkerSettings`) separately if needed.
4. Optionally bring up the stack via Docker (`docker compose up --build`).
5. Use the backend UI/API to manage frames, deploy scenes, and monitor logs.

Keep this file updated as architecture or workflows change so future agents have an accurate snapshot of the repository.
