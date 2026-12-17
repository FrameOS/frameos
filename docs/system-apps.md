# System apps

*Written 2026-12-04.*

The frame's own screens are ordinary JSX apps, written with the same toolkit
as any scene's (docs/jsx-ui.md), shipped in the image and run in a QuickJS
runtime of their own, the **system runtime**, whose heap no scene can take.
A scene that used up its JS heap, or whose runtime an out-of-memory abort
dropped, leaves the system runtime whole, so the way out of that scene still
opens.

That was the reason the scene switcher and the scene settings were Nim
building UI trees with class strings: so that they would work after a scene
had used up the JS heap. Its cost was the UI written in two languages, a
theme module to restyle the Nim side, the desktops' `grouped` written again
in Nim and the status screen drawn twice, and about 80 KB of flash.

| System app | Since | What it replaced |
|---|---|---|
| The scene switcher, `system/sceneSwitcher` ([scene-switcher.md](scene-switcher.md)) | 2026-12-04 | `system/sceneSwitcher/scene.nim` |
| The scene settings and the frame page, `system/sceneSettings` ([scene-settings.md](scene-settings.md)) | 2026-12-17 | `system/sceneSettings/scene.nim` |
| The status screen and the setup hotspot's screen of an ESP32, `system/statusScreen` | 2026-12-17 | `embedded_scene.nim`'s two drawings (pixie through `utils/status_screen.nim`, and a UI tree of its own); the firmware's lines of text stay as what shows when the app cannot draw (`fos_status_screen.c`) |
| A Pi's status scenes (`system/index`, `system/wifiHotspot`) and its boot screen | not planned | the boot screen is drawn before any runtime is up, so `utils/status_screen.nim` stays for it and the two scenes stay on it |
| The Scene store and the Terminal | planned | the repo samples, installed like any scene |

## What one is

A folder under `frameos/src/system/apps/<name>/`:

- `scene.json`: one scene, the shape of a scenes.json entry without its
  apps' files, written as the one app it is (`"app": "<key>"` and no nodes,
  docs/scene-apps.md): the scene stands on that app alone, so no graph
  interpreter (docs/graph-interpreter.md) starts beside it, and the image
  holds no graph. Its public fields are what the dispatcher hands it (`from`,
  `home`, `layout`, `fields`, `values`: the built-in scene contract,
  docs/scene-switcher.md "Opening and closing it").
- `config.json`: the app's, as any app's (strict JSON, docs/app-config-fixtures.json).
  No `permissions`: a system app is given what it needs through `app.frame`
  (below), never a red tag.
- `app.tsx`: the app. `get()` returns JSX; `onEvent` hears what its
  config.json lists. It keeps everything that must outlive a render in the
  scene's state (`frameos.setState`), because its interpreter may be let go
  between renders like any app's (docs/esp32-memory.md); a module variable is
  a cache at most.

`system/apps.nim` registers each folder's scene once
(`registerSystemApps`, `addSystemScene`) and hands out its export
(`systemSceneExport(id)`): the Linux runner's system scenes
(`system/scenes.nim`) and the one-scene host (`single_scene_host.nim`, the
ESP32 and the browser preview) start it by id as they started the Nim one.
The scene is an `ExportedInterpretedScene` with `system = true`; its
`FrameScene.systemApp` says so to the rest of the runtime. Its apps' files
come from `systemAppSources` (`SceneFiles` kind `sfSystem`), never a disk or a
slot: a frame cannot be sent a system app, and no plane lists one.

## Where it runs

`js_runtime/runtime.nim` `ensureSceneJs`: a scene with `systemApp` takes a
context of its own in the system runtime (`sjSystem`, `takeSystemContext`),
made with the first one asked for and kept for the life of the process; the
context goes when the scene does (`cleanupSceneJs`). Its JS apps run in that
context as any scene's do in its own.

- **On an ESP32** the system runtime allocates from an arena of PSRAM
  reserved at boot, before any scene runs (`fos_system_heap_reserve` in
  `main.c`; `FOS_SYSTEM_HEAP_BYTES`, `fos_qjs_glue.c`): the IDF's TLSF heap
  over one block (`multi_heap_register`), so its blocks never interleave with
  a scene's, and after an out-of-memory abort out of a system app the whole
  arena is made whole again (`fos_system_heap_reset`) because everything in
  it was that runtime's. The arena is a floor, not a ceiling: what does not
  fit in it (the switcher over 256 scenes) spills into PSRAM as a scene's
  blocks do, while there is room, each spilled block linked so a reset frees
  those too, under the scenes' ceiling (`FOS_JS_MEMORY_LIMIT`). So a scene
  that used up PSRAM still leaves the system apps the arena, and a big scene
  set costs PSRAM only while the list shows. A board with no PSRAM to spare
  gets no arena, and the system runtime allocates as the scenes do.
  `heapinfo` on the console prints the arena: its least free since boot, and
  the most that spilled past it, are what size it.
- **Elsewhere** (a Pi, the browser preview, a plane's render) it is a
  runtime with a ceiling of its own, `SystemJsHeapBytes` (4 MB: a desktop keeps a context for the frame page and one for each scene's settings open in a window, each about 350 KB on a 64-bit host), apart from
  every scene's.

## What the image holds

On a Pi and in the preview a system app's `app.tsx` is compiled when its
scene first runs, as any app's. An ESP32 holds no source:
`tools/prelude_bytecode.nim` (which already wrote the preludes and the graph
interpreter's files) compiles each system app to a QuickJS module's bytecode
at build time (`SystemApps`, `compileModule`), deflates it, and writes it
beside them with the source's checksum; `system/apps.nim` refuses to compile
against a stale one.
The scene's first run inflates it (`fos_inflate_image`, the ROM's tinfl) and
reads it in (`evalModuleNamespaceBytecode`: `JS_ReadObject`, the module's
imports resolved, run): nothing is parsed on the device. The firmware's
QuickJS patch that reads only what the preludes need reads a module too
(`components/frameos_quickjs/CMakeLists.txt`).

A system app imports nothing: it is one module, with the app prelude's
globals (`frameos`, the JSX factory) like any app.

## What the runtime gives it

A system app is a JSX app, and what the Nim scenes read from the host it
reads from `app.frame`, so every app could:

- `scenes`: the host's scene list (`scene_listing.nim` `listing()`, the
  `sceneSwitcherListing` hook), for a system app even where no desktop lists
  them (`windowSceneListing`). `keptOpen` and `windows` are a desktop's.
- `arrowless`: a board whose keys move nothing (`frame_keys.frameHasNoArrows`).
- `framePage`: the frame offers its own page (`frameSettingsRead` answers).
- `inWindow`: drawn in a desktop's window.
- `eventMap`, `paper`, `fast`, `round`, `theme`, `width`, `height`: as for
  any app.

And from the interpreter, what a built-in scene had:

- **The layout of the scene it was opened from** (`state.layout`,
  `ensureBuiltInLayout`, docs/scene-layouts.md), as `ownRun` built-ins wear it.
- **Its own keys**: its highlight is its focus, so the interpreter keeps it
  out of the scene's key ring (`uiKeyTaken`), and its `onEvent` hears the
  keys first.
- **Away on a desktop**: its state's `away`, set at `close`, is the
  dispatcher's `builtInAway` (`interpreter.runEvent`).
- **No automatic fit** (docs/asset-color-profiles.md): its picture is the
  frame's own UI, drawn in the panel's colours as the Nim screens were, so
  `utils/place_image.nim` leaves it alone (75 ms of every switcher render on an
  E1002).
- **A scale it stays usable at**: the frame's render scale held to 3/4 and to
  no less than 320 px of room (`render_scale.effectiveRenderScale`), so the
  settings that set the scale can always set it back.

What it asks of the dispatcher it asks as a scene (`frameos.dispatch`:
`setCurrentScene`, `sceneSwitcher`, `sceneSettings`, origin `scene`), and it
asks for no render a change of its state brings anyway (the contract's
`renderAfter: if-state-changed`): its handlers return `false`.

## Testing one

`frameos/src/system/apps/tests/`: the scene from its export, its events
through `runEvent`, its picture through `render`, its regions through
`uiTarget(id, mapSourceNodeId("<node id>"))`. `test_scene_switcher.nim` is
the switcher's whole behaviour (`FRAMEOS_SWITCHER_PREVIEWS=<dir>` writes its
pictures). To run it as an ESP32 does, from the deflated bytecode, build it
with `-d:frameosPreludeBytecode` after `tools/prelude_bytecode.nim`: off the
ESP32 `imageInflated` (runtime.nim) inflates with zippy. A host build with
`-d:frameosSystemJsHeapBytes=<bytes>` finds what an app needs of the system
runtime.

## What it costs

Measured on the generic ESP32-S3 image and a reTerminal E1002 (8 MB PSRAM,
e-paper), main's Nim switcher against the app, 2026-12-04:

- **Flash**: −3,120 bytes for the switcher (docs/esp32-image-size.md "The
  scene switcher as a system app"): its Nim was 21.1 KB, the app's bytecode
  10.0 KB deflated, the mechanism (the system context, module bytecode, the
  arena) about 4 KB that the settings and the status screen will share.
- **PSRAM**: the arena, 256 KB from boot. With the frame's own four scenes
  the open list leaves 35 KB of it free and spills nothing; with 256 scenes
  it spills 141 KB at most past the arena while the list shows, given back
  when it goes.
- **Time**, four scenes: the first opening after a boot 2198 ms (main 1916:
  most of both is setting the names in type, a cold glyph cache), a page
  536 ms (415), an opening after that 289 ms (69). The app's `get()` is
  30 to 80 ms of it, and an opening makes its context again and reads the
  bytecode (about 150 ms); the text its last layout set stays for the next
  (`forgetUiTarget`'s `keepLayout`). With 256 scenes a page is 444 to 1306 ms
  (main 193 to 997): `get()` about 200 ms of it, reading the host's list once
  an opening (`listedScenes`), not once a render.
