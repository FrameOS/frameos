# A scene that is one app

Most scenes are one JSX or JavaScript app drawn whole: a `render` event, the
app, and `render/image` stretching the app's picture over the canvas. Such a
scene is written as the app it is, and of the repo's 169 sample scenes 108
are ([The samples](#the-samples)):

```json
{
  "id": "calculator",
  "name": "Calculator",
  "app": "jsxUi",
  "apps": { "jsxUi": { "sources": { "app.tsx": "…", "config.json": "…" } } },
  "settings": { "refreshInterval": 3600 },
  "fields": []
}
```

`app` names an entry of the scene's own `apps` (a JavaScript app), and the
scene has no `nodes` and no `edges`. Everything else a scene carries
(`settings`, `fields`, `eventMap`, `layout`, `origin`, …) is as before. Its
`get()` is the picture, its `onEvent` hears the events it subscribes to, its
handlers run on taps and keys, and the scene's fields are what it reads from
`app.state`, as in the graph it stands for.

The scene says it is one app. Nothing takes a graph for one app by its
shape: a scene with nodes is its nodes. The one exception is the converter's
alone: a graph that is exactly the three nodes below is written as the scene
it stands for ([graph-to-app.md](graph-to-app.md) "A graph that is one
app"); no runtime and no plane looks at a graph's shape.

**It is the only kind of scene a runtime runs.** Since 2026.12.4 a scene
with nodes is written as such a scene wherever it is met, by `graphToApp`
([graph-to-app.md](graph-to-app.md): the graph's nodes and edges as one app
on the public API): by the planes for what they send, by a frame for what
it holds, and by the runtime when a graph starts.

## The graph it stands for

`docs/scene-app-fixtures.json` (`graph`) pins it; with `<key>` the app:

- `render`: an event node, keyword `render`
- `app`: an app node, keyword `<key>`, config `{}`
- `image`: `render/image`, config `{"placement": "stretch"}`
- `render` → `image` (`next` → `prev`), `app` → `image`
  (`fieldOutput` → `fieldInput/image`)

## Which scenes are one app

`sceneAppKey` (`key` in the corpus): `app` is a non-empty string naming an
**object** entry of the scene's own `apps`, and the scene has no nodes (an
empty list counts as none). Anything else is no app:

- a scene with nodes is never one app, whatever its `app` says;
- a built-in's keyword (`render/image`, `data/rstpSnapshot`) never becomes a
  node through `app`, so the cloud's guard of refused apps
  (`cloud/scene_guard.nim`) cannot be walked around this way.

## What the runtime does

The scene reader (`interpreter.readScene`, every host) sees `app` with no
nodes and gives the scene the three nodes it stands for (`sceneAppGraph`:
the `render` event, the app, `render/image` stretched; one constant text in
`frameos/src/frameos/scene_app.nim`). They are names: what a log line and the
editor call the app and its picture. The scene is marked as one app
(`ExportedInterpretedScene.oneApp`) and **stands on that app alone**: its
start makes the one app, and nothing else is set up. There is no program, no
kit, no edge to read and nothing to plan, for this scene or any other: the
compiler, the program and its natives, the node cache, the image planner and
the built-in Nim apps a graph ran left the tree in 2026.12.4
([graph-to-app.md](graph-to-app.md) "What went").

Its render is `interpreter.runSceneApp`, which does what that graph did, in
its order:

1. the canvas is offered to the app as the place to draw (what the planner
   gave the graph's one edge: a stretched picture is made in the live
   canvas, no second image);
2. the app's `get()` runs. An app that throws, or returns no picture, gets
   its error painted over the canvas, with the `interpreter:setField:error`
   line;
3. the offer is withdrawn, the background still owed is painted, and the
   picture is placed over the canvas by `utils/place_image.nim`
   (`placeImage`), the one call `render/image` draws with too: the frame's
   automatic color fit on the rectangle it covers included. A picture that
   cannot be placed (a draw that fails when memory does) is the listener's
   error line; the graph's `render/image` painted it as well, which was
   520 B of the ESP32 image.

The log lines, the node ids in them and the debug profile's two node lines
are those of the graph it stands for. `test_scene_app.nim` holds it: the
scene as written draws what its app draws; written as the graph it stands
for, which the runtime writes back as an app when it starts, it is the same
picture, and so is every offline sample that is one app; an app that throws
or returns no picture has its error painted and logged; the debug profile
names the app and what draws it.

Only a scene that says `app` is read this way. A scene written as those
three nodes is a graph, written as an app by the converter like any other:
the runtime never looks at a graph's shape.

Until 2026.12.4 the runtime ran graphs too, and `-d:frameosNoGraph` built
it without them (`docs/greenfield.md` step 1.7's measure and guard). Every
build is that build now, and the switch is gone.

### Where the app runs

A scene's app runs in a QuickJS context of the scene's own
(`js_runtime/runtime.nim`, `ensureSceneJs`), set up when the app first runs:

- **Where there is room** (a Pi, an ESP32 with more than 8 MB of PSRAM, an
  ordinary browser preview): in a QuickJS runtime of its own, with its own
  heap, its scene's heap budget and its own garbage collector. A scene that
  runs out of memory, or whose runtime an out-of-memory abort drops, takes
  no other scene with it, which matters when several render together (a
  layout, `<Scene>`s, windows).
- **On an ESP32 with 8 MB of PSRAM or less** (and the preview simulating
  one): in a context of its own, a realm with its own globals and
  built-ins, in one runtime every scene shares. What its code does to
  `globalThis` or `Array.prototype` no other scene sees, but the heap, the
  budget and an out-of-memory abort are shared: after one, every scene in
  the runtime sets itself up again on its next run.

The context the shared runtime is made with goes to whichever scene needs
one first, so an 8 MB board showing one scene pays for one runtime and one
context; a context a scene had is never handed to another. A scene with no
app (it draws its background) asks for neither.

Measured on a 64-bit host: a runtime with its first context is 155 KB, one
more context in it 40 KB. `deviceMemoryBytes` (utils/memory.nim) says which
case a device is: the PSRAM heap's size on an ESP32
(`fos_psram_total_bytes`), the simulated ceiling in the preview, 0 (plenty)
on a Pi. A scene's runtime or context closes with the scene, and the
garbage collector runs right after, so the next scene gets the memory.
frame.json's `js` ceilings are applied to a live runtime in place.

In its context the app is two things (`app_runtime.ensureReady`), after
the app prelude, which is evaluated once a context:

- its modules, named `#<key>/app.ts` (`modulePrefix`); error text has the
  prefix taken off (`appText`), so it still reads `app.ts:12:3`;
- an entry in the prelude's `__frameosApps` (`__frameosAddApp`): its module
  namespace, the `app` object its functions are called with, the handlers
  of its last UI (`jsx.nim` writes them there, not on a global).

The bridge knows which app is calling from the env of the call
(`withAppEnv`, which puts the caller's back: a `<Scene>` runs another
scene's app inside this one's render), never from the context. An app's
interpreter going (the release after a render on a frame that sleeps, a
decode short of memory, an out-of-memory abort) is its scene's context
going, and only while the app is not mid-call. A module stays in the
context until the context goes (QuickJS does not unload one), so an app
released alone (`releaseJsAppRuntime`) leaves only its entry. A layout the
frame stops wearing closes its context (`interpreter.dropLayout`). An app
with no interpreted scene around it (the app tests, a bare runtime in a
test) gets a QuickJS of its own.

While an app's module compiles on an ESP32 its runtime runs no collection
(`holdCollections` / `releaseCollections` in `burrito.nim`, around the
compile in `app_runtime.ensureReady`). What a compile allocates stays, so a
pass in the middle of it walks the whole heap and frees nothing, and the
first scene after a boot got two: QuickJS collects when the heap passes a
threshold that starts at 256 KB and is half again the heap after each pass,
and a start takes the heap through both. On a SenseCAP opening the
Calculator in the Windows 98 desktop (2026-12-09, a collection counter on
the debug render line, three starts a build, builds in turn) the passes
came at 291 and 437 KB, 10.8 and 28.8 ms, and freed nothing; held, that
first render is 1,716 → 1,662 ms and its compile 689 → 647 ms (builds
without the counter: 1,710 → 1,664 ms). The threshold afterwards is what a
pass would have left (half again the heap: 647 KB, 656 before) and never
lower than the compile found it, so the hold takes passes away and adds
none: QuickJS has no reader for its threshold, and the firmware's copy of
quickjs.c gets one (`fos_js_gc_threshold`, the component's CMakeLists.txt).
A switch to another scene later ran no pass before or after: the threshold
is past its heap by then. Held only with 2 MB of render memory free and a
heap under 1 MB: short of memory, or with a megabyte that may be garbage, a
pass is worth what it frees. The image: +240 B.

`tests/test_scene_runtimes.nim` (an 8 MB board's contexts counted) and
`js_runtime/tests/test_scene_shared_js_apps.nim` (the app in its scene's
context, both ways) hold it.

The runtime's four readers of a scene's raw JSON ask `sceneNodes` /
`sceneEdges` instead of `scene{"nodes"}`: the cloud's guard and the hub
client's check of a pushed set, the apt packages a setup installs, and the
scene store's check for red permissions.

Measured on the SenseCAP Indicator with #1241's build (2026-12-06, two
builds alternating on one board, while a one-app scene still ran inside a
program): no program around the app is −2.8 ms on a
Calculator key (the 4.5 ms of the program's natives gone) and −90 ms on a
scene start, about half of it the compile.

## Fields

The scene's `fields` are the one declaration, and the app reads them from
`app.state.<name>`, live. There is no node to set or wire the app's own
`config.json` fields, so they keep their defaults: an app written to be a
scene reads `app.state`.

## The samples

**A sample is written as one app when it is one app already and nothing more:
a `render` event, one app of the scene's own, `render/image`, and at most
state nodes that hand the scene's fields to the app's.** 108 of the 169 scenes
under `repo/scenes`, and the playground's Welcome. 100 of them were exactly
the graph above. 8 had the scene's state wired into the app's own fields by
state nodes (Color cycling, Countdown, DVD Logo Bounce, Flip clock, Marble
maze, Nixie clock, Pixel toys, Sand): their apps read the scene's fields from
`app.state` now, under the scene field's name (Color cycling and Pixel toys
read `quality`, which fed `pixelSize`), and declare none of their own for
them.

Everything else stays a diagram: more than one app, a built-in app beside it
(text, a split, a download, a branch, a sleep), a code node, an event with a
flow of its own, a node that caches. Such a sample can be written as one app,
and 60 of the 61 were, between 2026.12.2 and 2026.12.3 (#1276 to #1290). It
was taken back because of what it cost:

- **The settings of its nodes go.** A node's app has fields of its own, set on
  the node: an agenda's colors, a calendar's search and how far ahead it
  reads, Chart's axes, OpenAI's model. A scene that is one app has no node to
  set them on, so each is either gone or a default in a `config.json`.
- **What a node did is written again in JavaScript.** SD card image is one
  line of code as a diagram and 142 as an app, Slideshow with motion 23 and
  151, a rich text 29 and 123.
- **Its parts can no longer be swapped.** Another photo app before the same
  caption, another feed before the same agenda is one edge of a diagram.

So a conversion must lose no setting: every field of the app is a field of
the scene, or one nobody sets.

**A sample that is one app says `"frameosVersion": "2026.12.3"` or newer in
its `template.json`**: the first FrameOS that reads `app`. The store lists it
for frames of that version on and installs it on no older one
(`repo_scenes.py check` refuses a template that does not say it).

A field of the app's own that no scene sets stays in its `config.json` at
its default: a test's knob (`seed`, `msPerRender`, a clock's `at`), set by a
test or by the node of a scene written as a graph for it
(`e2e/scenes/pixelToys.json`, `jsxSquareKitchenSink.json`).

A new sample goes by the same line.

No runtime runs a graph any more: a sample that is a diagram runs as the app
the converter writes of it, like anybody's ([graph-to-app.md](graph-to-app.md)).
It refuses one node, the web page's, so the Chromium Screenshot does not run
on this runtime and its scene says which node ("What is not written" there).

Where a sample goes straight to a device, it goes as that device's runtime
reads it: a plane's install is lowered at the push like any scene, the
playground builds the graphs for its release's runtime, and the browser
flasher sends a standalone board the graphs when the release it writes is
from before `firstRuntime` (`scenesForRelease`, cloud/docs/flasher.md).

## In the editor

`scene.json` of a scene that is one app opens as a form: its settings, its
state variables and its events, and no diagram. The file tree is the same
for every scene (`scene.json`, then a folder per app); the host's other
panels (the JSON, the store's Preview) are buttons in the form's header. A
diagram's `scene.json` is the diagram, as before.

The app editor and the file tree are keyed by node, so inside the editor
such a scene carries the three nodes it stands for with its `app` kept
beside them (`sceneIntoEditor`, at `frameLogic.sanitizeScene`, the way every
scene enters the form). They never leave it: a save, a preview and what the
AI is handed are the scene as written, `app` and no nodes
(`sceneOutOfEditor`, `frontend/src/utils/sceneAppConvert.ts`), and the
comparison that says "unsaved" compares scenes that way. If those nodes were
changed under it (the AI, the JSON panel), the scene is no longer its app:
it is saved as the diagram it now is, without `app` (`graphIsSceneApp`).
That check is only ever asked of a scene that says `app`.

**Main app**, in the scene settings (a scene's and a template's alike), says
which of the scene's own apps is the scene: its JavaScript apps that draw an
image, or "None (a diagram)". Choosing an app on a diagram makes the scene
that app, and the diagram, with its nodes and their settings, is lost;
choosing another of its apps switches; None turns it back into a diagram, of
the three nodes it stood for, which draws the same. The scene's `apps` stay
through all of it (`sceneWithMainApp`, `sceneMainAppLogic`). It is a
temporary control: while scenes move from diagrams to apps.

Everywhere else the SPA reads a scene's nodes through `sceneNodes` /
`sceneEdges` (`frontend/src/utils/sceneApp.ts`, which replays the same
corpus as the runtime): what a scene needs, what it may do, its secrets, its
errors' nodes. The live preview's runtime can be a release's from before
`app`, so the preview is handed the graph (`expandSceneApps`): a runtime too
old to read `app` is the one case a graph is made from an app.

## On the planes

Both planes hold a scene that is one app as it is written, `app` and no
nodes. Their readers of a scene's nodes ask `scene_nodes` / `scene_edges`
(`backend/app/utils/scene_app.py`) and `sceneNodes` / `sceneEdges`
(`frontend/src/utils/sceneApp.ts`, which the cloud imports): what a scene
may be granted, which apps it uses, the layout rule, the AIs' checks, the
MCP tools' summaries. The same corpus pins all of them.

**A graph is made from an app in one case: for a runtime too old to read
`app`.** The first that reads it is `firstRuntime` in the corpus (2026.12.3,
the release with #1268). `runtime` in the corpus is what each is sent:

- **A frame a plane manages**: the one function every path to a device
  already goes through for retired apps, `scenes_for_runtime` (backend) and
  `scenesForRuntime` (cloud), expands such scenes for a runtime from before
  `firstRuntime`. A frame that never said its version counts as the current
  release, as it does for retired apps. A new path to a device goes through
  those functions and gets this for free.
- **The cloud's own renderer** (virtual frames, boards rendered on the
  server, the AI's render check) is a release's runtime: it gets the scenes
  as a frame of its version would (`scene-render.ts`). So does the
  playground.
- **A preview in the browser** runs in a release's runtime too (the cloud
  pins one), so whatever posts scenes to the preview worker hands it the
  graph: `scenesJsonForPreviewRuntime` (`utils/sceneApp.ts`) for the
  editors' render check after an AI delivery, the frame's live preview, the
  workspace's previews and the AI evals' renderer, and `expandSceneApps` for
  the scene workspace's live preview. Without it a one-app scene draws
  blank there until the pinned release reads `app`.
- **A frame with no plane** installs from the store's
  `GET /api/store/scenes/<id>/scenes.json`. A runtime before 2026.12.4 says
  nothing of itself there, and the route serves the graph unless the caller
  says it reads the form (`?app=1`): the workspace, the editors, the MCP
  tools and a backend's own store install ask for it as written; such a
  frame, and an app from before this, get what they have always got. From
  2026.12.4 a frame says which runtime it is (`?runtime=<version>`) and is
  answered as a plane would send it (`scenesForFrame`): a scene that is one
  app as it is written, and a graph as the app written from it
  ([graph-to-app.md](graph-to-app.md) "Sent to a frame").
- **A store zip** (`GET /api/store/scenes/<id>/download`) is saved by hand
  and imported anywhere, an older backend included, so it holds the graph
  too unless asked `?app=1` (`rebuildZipWithSceneOrigins`). A backend that
  reads the form asks: `store_zip_url_as_written` adds it to a store's
  download URL when a template is installed from one.

What is stored is never changed by any of it.

## The scene AIs

`docs/scene-guide.md` ("A scene that is one app") teaches the form to every
scene author, the scene AIs on both planes among them: a scene that is one
JS app drawn whole is written as that app, with its fields on the scene and
read from `app.state`; anything that needs more is a graph. The lint reads
such a scene as the app it is, `edit_app_source` edits its app by key, and
the render check goes through the same lowering as a frame.

## What is not there yet

1. the scene AIs are still shown a sample that is one app as its graph
   (`get_example`'s `exampleScenesForModel` on the cloud, `scene_nodes` in
   the backend's catalog), as from before the scene guide taught `app`:
   what a model reads should be what it is told to write, and showing the
   samples as written runs the AI evals;
2. a backend's own zip export (a template, a frame's scenes) is as stored:
   an older backend that imports one holding a scene that is one app reads
   it as empty. Most of the repo's own samples are such scenes now.
