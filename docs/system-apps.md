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
  Its `permissions` name the calls it makes, as any app's do: the scene
  settings state `frame` and `store`, because the frame page is drawn from
  `frameos.frame` and a layout is chosen with `frameos.storeAction`; so does
  the switcher, whose tiles' menu keeps the favourites through
  `frameos.frame` and updates and removes a scene with `frameos.storeAction`
  (docs/scene-switcher.md "A tile's menu"). The status screen states none:
  what it needs is on `app.frame` (below).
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
- **Memory running short leaves a system app's interpreter alone**
  (`app_runtime.inSystemArena`): all of it is the arena, where no picture can
  be made, so letting it go frees nothing and costs the next key or tap the
  start of it again. It was let go like a scene's until 2026-12-17: under a
  desktop on the CrowPanel Advance 7.0" the scene list and the settings lost
  theirs at every open. One that ran over the arena, or that keeps pictures,
  holds memory a scene can use, and goes as a scene's does.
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

Two things are a system app's alone, because they are the frame's own and
no scene's to read:

- `app.frame.status`: what the status screen says (`frameStatus`, set by
  the host that draws it: the frame's name, panel, address, who manages it
  and how that link stands, the version, and under `hotspot` the setup
  network's name, passphrase and page). No other app has the key.
- More operations of `frameos.frame` (`frame_page.nim`, through the one
  native the Terminal has, `jsFrame`): `page` (where a built-in scene stays
  open, the layouts on the frame, the panel), `name`, `state`, `layout`
  (a layout's settings, or any scene's as it would start) / `setLayout`,
  `keys` / `setKeys` (the service keys typed on the frame),
  `app`, `favourites` (the scene list's, docs/scene-switcher.md
  "Favourites"). For a system app `read` keeps the frame's `link` and `action`
  takes `unlink`, which the Terminal's never do.

And from the interpreter, what a built-in scene had:

- **The layout of the scene it was opened from** (`state.layout`,
  `ensureBuiltInLayout`, docs/scene-layouts.md), as `ownRun` built-ins wear it.
- **Its own keys**: one that listens for the keys walks its own (the
  switcher: its highlight is its focus, so the interpreter keeps it out of
  the keys' ring, `uiKeyTaken`, and its `onEvent` hears every key). One
  that does not (the scene settings) has the keys' ring like any JSX app,
  but its own alone: no key at the frame's page walks into the layout
  around it (`paged`, `ring` in `interpreter.runEvent`).
- **Away on a desktop**: its state's `away`, set at `close`, is the
  dispatcher's `builtInAway` (`interpreter.runEvent`).
- **No automatic fit** (docs/asset-color-profiles.md): its picture is the
  frame's own UI, drawn in the panel's colours as the Nim screens were, so
  `utils/place_image.nim` leaves it alone (75 ms of every switcher render on an
  E1002).
- **A scale it stays usable at**: the frame's render scale held to 3/4 and to
  no less than 160 px of room (`render_scale.effectiveRenderScale`), so the
  settings that set the scale can always set it back.
- **The keyboard coming and going is a render**: a field's keyboard on the
  screen is the frame's, and an app is not told of it, so a render that
  would only have replayed the app's last tree runs `get()` again when the
  keyboard came or went (`keysMoved`, app_runtime.nim): the settings lay
  their form out in the room the keyboard leaves.
- **Its buttons lit at a press, and heard**: the switcher and the settings
  hear every press (`pointerDown` in their config.json) only to know
  somebody is there, so a system app's page is no target of its own
  (`interpreter.takesPresses`): the press map says its elements' boxes
  alone, which is what the touch task shades under a finger, or clicks for
  on e-paper, before any render (docs/realtime-rendering.md "A press shows
  at once", docs/server-rendering.md "The click").
- **The Back key**: a frame's Back key with nothing of the keys' to let go
  of (no list open, no keyboard up, no ring) is the frame's `back`, which
  such an app hears as any scene does (`interpreter.runEvent`): the
  settings go a page back on it.

What it asks of the dispatcher it asks as a scene (`frameos.dispatch`:
`setCurrentScene`, `sceneSwitcher`, `sceneSettings`, origin `scene`), and it
asks for no render a change of its state brings anyway (the contract's
`renderAfter: if-state-changed`): its handlers return `false`.

## The plain status screen

The status screen is the one system app a frame cannot do without: with no
scene to show it is all the panel says, and over the setup hotspot it is
how a phone learns the network and its passphrase. So an ESP32's firmware
keeps a way to say the same facts with no runtime at all,
`main/fos_status_screen.c`: lines of text in its 5x7 font, straight into
the panel's buffer. `fos_status_screen_show_portal` is the hotspot's (its
network, its passphrase, the setup page), as it was before the app;
`fos_status_screen_show_status` the frame's name, its address and who
manages it under "No scenes installed yet".

It shows when the app did not draw. `renderStatusInto`
(`embedded_scene.nim`) raises `StatusScreenError` then (the bytecode
refused, no room for the system runtime, a throw in `get()`), and from then
on without trying again until a scene has shown (`statusScreenGone`). The
render that asked fails with no error frame (`statusScreenFailed`,
`embedded_main.nim`): the frame of words any other failed render draws
says nothing of the frame, and over the hotspot it would hide the
passphrase. The firmware then draws the lines (`show_plain_status`,
`show_portal_screen` in `fos_client.c`), once for the same lines: their sum
is kept through a deep sleep, so e-paper is not refreshed for text it
already shows. An out-of-memory abort out of the app is a failed render
like any other and ends the same way.

A bench image made to fail (the app's bytecode replaced by text, 2026-12-17,
a reTerminal E1002 with no scenes) logs `SyntaxError: invalid version`
once, then `render failed: the status screen's app does not draw it` and a
failed render at each try, ten seconds apart. The panel refreshed once
after the first of them (28 s on that Spectra) and not again, which is the
lines drawn once: nobody was at the board to read them, and a board with
no render keeps no picture to fetch. The hotspot's screen was not made to
fail on a board. The first such image, from before the render failed,
showed what that rule is for: the render's error frame was drawn and
reported as a picture, and the lines never came.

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

The scene settings with the frame page, and the status screen, main's Nim
screens against the apps, 2026-12-17:

- **Flash**: −40,144 bytes for the settings and −15,056 for the status
  screen, each by itself against main (docs/esp32-image-size.md "The
  settings and the status screen as system apps, the event rules in C").
  The settings' Nim was 62.2 KB and its bytecode is 42.0 KB, 21.3 KB
  deflated; the status screen's two Nim drawings were 20.5 KB and its
  bytecode is 10.7 KB, 5.7 KB deflated.
- **PSRAM**: the settings fill the arena. On the E1002 the form of a scene
  with sixteen fields leaves 3.5 KB of the 256 KB free and has 39 KB past it
  (47 KB at most, the frame page 30 KB); on an 800x480 LCD (an Elecrow
  CrowPanel Advance 7.0") 57 KB at most. All of it comes back when the page
  closes (237 KB of the arena free again, nothing spilled). The status
  screen alone leaves 87 KB of the arena free and spills nothing.
- **Time** on the E1002: the form's first opening after a boot 2969 ms
  (main 1396: the bytecode read, and the glyph cache cold for the page's
  type), an opening after that 1464 ms (main 1358 to 1396), a step of the
  keys' ring 135 ms. The status screen's first render is 705 ms and 91 to
  109 ms after it. On the LCD a tap's render of the form is 54 to 117 ms,
  in place.
- **The 13.3" E1004**, the board with the least memory for its panel, was
  asked by proxy (2026-12-17, its own USB port broken): a CrowPanel 4.2" with
  the same 8 MB of PSRAM, `set panel EPD_13in3e`, and an image whose panel bus
  drives nothing, so the firmware makes the E1004's canvas and buffers and
  runs in what is left. Upright, the settings, the scene list and the frame
  page over the Clock, Weather and the Kitchen sink leave 1.3 to 2.4 MB free,
  and ten heavy samples and those never took the PSRAM under 804 KB (618 KB
  in the reTerminal layout). The wasm model, held to the board's memory, says
  the same within 0.1 MB for the settings over the Clock and Weather and
  within 0.6 MB everywhere (`docs/ai-chat.md` "Renders run in the frame's
  memory"). Sideways main ran out, for another reason: docs/esp32-memory.md
  "A sideways 13.3" copied its picture".
