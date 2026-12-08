# A scene that is one app

Most scenes are one JSX or JavaScript app drawn whole: a `render` event, the
app, and `render/image` stretching the app's picture over the canvas. Such a
scene is written as the app it is, and of the repo's 169 sample scenes 111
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
shape: a scene with nodes is its nodes.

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
(`ExportedInterpretedScene.oneApp`) and **stands on that app alone**:

- it **has no program**: nothing is compiled at its start and no kit is
  evaluated in its context;
- **none of its graph is set up**: no edge is read, nothing is planned, and
  no `render/image` app is made to draw it. Its start makes the one app.

Its render is `interpreter.runSceneApp`, which does what that graph did, in
its order:

1. the canvas is offered to the app as the place to draw (what the planner
   gives the graph's one edge: a stretched picture is made in the live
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
are those of the same scene written as its graph. `test_scene_app.nim` holds
the two together: the scene as written against the same scene written as
its graph, on that graph's program (pixels, log lines, the profile's lines
whole; the error cases as a Pi and as an ESP32 run them), and every offline
sample that is one app (97) against the graph it stands for.

### The apps-only build

Since nothing on that path reaches the graph, the runtime builds without
one: `-d:frameosNoGraph` (`interpreter.GraphRuntime`). In that build a scene
is an app or it does not start (`... is a node graph: this FrameOS runs only
scenes that are one app`), and the compiler, the program and its natives,
the node cache, the image planner and every built-in Nim app are not in it,
because nothing calls them: the switch is a `when` at each call into the
graph and fences no definition. No release is built so. It is the measure
of `docs/greenfield.md` step 1.7 (the ESP32 image without the graph's
runtime) and its guard: `test_scene_app_only.nim` is compiled so and renders
every offline sample that is one app, so a change that makes a one-app scene
reach into the graph again stops compiling there. An image:
`FRAMEOS_EXTRA_NIM_FLAGS=-d:frameosNoGraph` to `ci_build_image.sh`.

Only a scene that says `app` is run this way. A scene written as those three
nodes keeps its program like any graph: the runtime never looks at a graph's
shape. An app's `execNode` / `getDataNode` do nothing on a scene that is one
app (it has no node to name).

The runtime's four readers of a scene's raw JSON ask `sceneNodes` /
`sceneEdges` instead of `scene{"nodes"}`: the cloud's guard and the hub
client's check of a pushed set, the apt packages a setup installs, and the
scene store's check for red permissions.

Measured on the SenseCAP Indicator with #1241's build (2026-12-06, two
builds alternating on one board): no program around the app is −2.8 ms on a
Calculator key (the 4.5 ms of the program's natives gone) and −90 ms on a
scene start, about half of it the compile.

## Fields

The scene's `fields` are the one declaration, and the app reads them from
`app.state.<name>`, live. There is no node to set or wire the app's own
`config.json` fields, so they keep their defaults: an app written to be a
scene reads `app.state`.

## The samples

A sample that is one app is written as one: 111 of the 169 scenes under
`repo/scenes`, and the playground's Welcome. 100 of them were exactly the
graph above. The other 11 were that graph with the scene's state wired into
the app's own fields by state nodes (Color cycling, Countdown, DVD Logo
Bounce, Flights Above Me, Flip clock, Marble maze, Nixie clock, Pixel toys,
Sand, Visited World Map, Word clock): their apps read the scene's fields
from `app.state` now and declare none of their own for them. What a node
did for such an app, the app does:

- a state node into a field is `app.state.<name>`, under the scene field's
  name (Color cycling and Pixel toys read `quality`, which fed `pixelSize`);
- a code node that handed the app the time is the app's own `Date` (Word
  clock);
- a node's cache is the app's `frameos.remember` where it saved a request
  (Flights Above Me asks for the sky once in five minutes), and nothing
  where it only saved a redraw (Visited World Map).

A field of the app's own that no scene sets stays in its `config.json` at
its default: a test's knob (`seed`, `msPerRender`, a clock's `at`), set by a
test or by the node of a scene written as a graph for it
(`e2e/scenes/pixelToys.json`, `jsxSquareKitchenSink.json`).

A new sample that is one app is written this way. A sample is a graph when
it needs one: several apps (a feed, then the panel that draws it), an app
from `repo/apps` set up by its node's config, built-in apps and code nodes
around a picture, event and dispatch nodes.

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
  playground, and the editor's live preview.
- **A frame with no plane** installs from the store's
  `GET /api/store/scenes/<id>/scenes.json` and says nothing of its runtime.
  That route serves the graph unless the caller says it reads the form
  (`?app=1`): the workspace, the editors, the MCP tools and a backend's own
  store install ask for it as written; a frame, and an app from before this,
  get what they have always got.

What is stored is never changed by any of it.

## What is not there yet

1. the scene AIs still write the graph (the scene guide does not teach
   `app` yet: that change runs the AI evals). Until then a sample that is
   one app is shown to them as its graph (`get_example`'s
   `exampleScenesForModel` on the cloud, `scene_nodes` in the backend's
   catalog): what a model reads is what it is told to write;
2. a frame with no plane whose runtime reads `app` still gets the graph
   from the store (it does not ask `?app=1` yet): the same picture, through
   the program;
3. a store zip downloaded by hand is what was published: an older backend
   that imports one holding a scene that is one app reads it as empty. Most
   of the repo's own samples are such scenes now.
