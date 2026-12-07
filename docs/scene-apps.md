# A scene that is one app

Most scenes are one JSX or JavaScript app drawn whole: of the 163 samples,
98 were exactly a `render` event, the app, and `render/image` stretching the
app's picture over the canvas. Such a scene is written as the app it is:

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
(`settings`, `fields`, `eventMap`, `layout`, `origin`, …) is as before.
Its `get()` is the picture, its `onEvent` hears the events it subscribes to,
its handlers run on taps and keys, and the scene's fields are what it reads
from `app.state`, as in the graph it stands for.

This is step 1.1 of `docs/greenfield.md`: the app as the unit of a scene.
The graph stays, as an editor feature and for scenes that need more than one
app; a scene that is one app is just not written as one.

## The graph it stands for

`docs/scene-app-fixtures.json` (`graph`) pins it; with `<key>` the app:

- `render`: an event node, keyword `render`
- `app`: an app node, keyword `<key>`, config `{}`
- `image`: `render/image`, config `{"placement": "stretch"}`
- `render` → `image` (`next` → `prev`), `app` → `image`
  (`fieldOutput` → `fieldInput/image`)

Every implementation writes exactly this graph: the runtime's reader
(`frameos/src/frameos/scene_app.nim`, used by `interpreter.readScene` and the
runtime's raw readers of a scene's JSON), the backend
(`backend/app/utils/scene_app.py`) and the SPA and the cloud
(`frontend/src/utils/sceneApp.ts`).

## Which scenes are one app (`key`)

`sceneAppKey` / `scene_app_key`: `app` is a non-empty string naming an
**object** entry of the scene's own `apps`, and the scene has no nodes (an
empty list counts as none). Anything else is no app: a scene of nodes is
never one app whatever its `app` says, and a built-in's keyword
(`render/image`, `data/rstpSnapshot`) never becomes a node through `app`, so
the cloud's guard of refused apps (`cloud/scene_guard.nim`) cannot be walked
around this way.

Every reader of a scene's nodes asks `sceneNodes` / `sceneEdges` (or
expands the scene first), never `scene.nodes`: a scene that is one app has
none.

## Which graphs are written as one app (`collapse`)

A graph is written as one app when it is exactly the graph above up to its
node and edge ids and positions:

- three nodes and two edges;
- an event node with keyword `render`, no filter (no `config` keys, no
  `label`);
- an app node whose keyword is an object entry of the scene's `apps`, with
  no `config` keys, no `cache`, no `sources` and no `name` of its own;
- a `render/image` node, not cached, whose config says `placement:
  "stretch"`, and at most `blendMode: "normal"` and `offsetX` / `offsetY` of
  `0` (a number or a string) beside it (its default placement is `cover`:
  a graph without one stays a graph);
- `render` → `image` by `next` → `prev`, the app → `image` by
  `fieldOutput` → `fieldInput/image`.

What is written is the scene with `nodes` and `edges` removed and `app` set;
every other key is kept. What is lost is only the editor's (ids,
positions).

## What each runtime is sent (`runtime`)

The runtime reads `app` from **2026.12.3** (`firstRuntime`). Both planes'
one path to a device (`scenes_for_runtime` / `scenesForRuntime`, the same
function the retired apps go through, `docs/retired-apps.md`) sends an
older runtime the graph instead; a current one, and an unknown one (a fresh
install of the current release), the scene as it is.

## On the frame

The reader expands the scene into the graph, so everything after it (the
planner, the apps, layouts, holes, windows, rhythm) is what it was. Its
render needs no program: `scene_compiler.singleApp` recognizes the shape (in
either spelling, so every stored scene of that shape gets it too), the
compiler writes no program for it, and `interpreter.runSceneApp` does what
the program's render listener did, step for step and with the same log
lines: the image node's hints offered, the app's value set as its image (an
app that throws gets its error painted there), the hints withdrawn, the image
node run. Such a scene compiles no program at its start and evaluates no
program kit in its context. `test_scene_app.nim` renders every offline
sample of that shape both ways and compares them pixel for pixel.

An app's `execNode` or `getDataNode` on such a scene (none of the shape's
apps calls either) makes it run the program its graph compiles to from then
on (`asProgram`).

## In the editor

The scene workspace (a frame's scene page, a saved scene, the store's page)
lists every scene the same way: `scene.json`, then a folder per app. It
holds a scene as its graph: a scene that is one app comes in expanded with
its `app` kept beside the graph, which is what says it is one app
(`sceneIntoEditor` in `frontend/src/utils/sceneAppConvert.ts`, from
`sanitizeScene`), and goes out written as the app while its graph is still
that app's shape (`sceneOutOfEditor`: a save, a preview, the AI). A diagram
goes out as its graph whatever its shape: only a conversion makes a scene
one app.

`scene.json` of a scene that is one app is no diagram: it is a form of the
scene's settings, state variables and events (`OneAppSceneJson` in
`frontend/src/embed/SceneEditorBody.tsx`; the host's other panels, the JSON
and the store's Preview, are buttons in its header), with **Convert to
diagram**, which drops `app` and shows the graph to add to. A diagram's
`scene.json` has **Convert to one app** in its header
(`frontend/src/embed/OneAppControl.tsx`): pick one of the scene's own
JavaScript apps that outputs an image, or a new JSX app (`config.json` and
`app.tsx`, the way to start a scene as one app from a blank one). Before it
converts, the dialog lists everything that changes (`oneAppPlan`): the other
nodes and apps that go, inputs wired into the app, the picture's placement,
and the app node's own values, which become the app's `config.json`
defaults unless a scene field of the same name would take their place on the
frame. Both are unsaved, like any edit.

## Fields declared once

A scene declares a field once. A field of a JavaScript app's `config.json`
that the app's node neither sets in its config nor has wired takes the
scene's field of the same name, read live before each run (`get`, `run`,
`onEvent`) as a wired input is, in place of its `config.json` default
(`sceneFieldsOf` / `takeSceneFields` in `js_runtime/app_runtime.nim`). The
node's own config and a wired input still win. So a scene that is one app
reads its fields as its own, and the state node and edge per field that
forwarded a scene field into the app field of the same name ("Analog clock
face": 15 state nodes, 18 edges) say nothing the runtime does not already
do. Built-in Nim apps are not changed: they are leaving the image (decision
3 of `docs/greenfield.md`).

Of the samples, one app field met an unset, unwired scene field of the same
name with another value before this rule (Weather's `hours`, on panels in
current and daily mode, which draw no hours).

A runtime from before 2026.12.3 does not do this, so both planes' one path to
a device (`scenes_for_runtime` / `scenesForRuntime`, after the `app`
expansion) gives it the forwarding back: for each such field a state node
`<node>-field-<name>` and an edge `<node>-field-<name>-edge` into
`fieldInput/<name>` (`docs/scene-app-fixtures.json`, `fields`). The editor no
longer needs to draw them. The samples that are diagrams keep theirs: only
the six that became one app once theirs were gone lost them
(`frameos/tools/convert_scene_fields.py` can take them out of a file).

## Typed values

A field's value is written as what it is: a `boolean` field's as `true` /
`false`, an `integer` or `float` field's as a JSON number, in a scene
field's `value` and in an app node's config alike (`docs/scene-value-fixtures.json`;
`frontend/src/utils/sceneValues.ts`, `frameos/tools/convert_scene_fields.py`).
Text that is no such value (`"yes"`, `" 1.5"`, `"Infinity"`, an integer past
2^53) stays text. Every supported runtime reads both forms (JS apps since
May 2026, `runtimeConfigFromNode`; Nim apps since September,
`app_config.nim`; scene fields through `valueFromJsonByType`), and the planner
reads `0` and `"0"` alike (`configFieldString`), so no plane lowers it for an
older frame. A state node's `data.value` is not a field and stays as it is.
The editor writes values typed when it saves (`typedSceneForSave` in
`normalizeFrameForSubmit` and the embedded editor's `scenesOut`) and compares them typed (`normalizeSceneForComparison`),
and the samples written as one app are typed (`convert_scene_fields.py`; the
diagrams among the samples are as they were). The cloud's
scene lint asks the scene AI for the typed form, and counts a required field
of a JavaScript app as set when the scene declares one of its name.
