# A scene that is one app

Most scenes are one JSX or JavaScript app drawn whole: of the 163 samples,
about 100 are exactly a `render` event, the app, and `render/image`
stretching the app's picture over the canvas. Such a scene can be written
as the app it is:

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
nodes and gives the scene its app and what draws it (`sceneAppGraph`: the
`render` event, the app, `render/image` stretched; one constant text in
`frameos/src/frameos/scene_app.nim`). The scene is marked as one app
(`ExportedInterpretedScene.oneApp`) and **has no program**: nothing is
compiled at its start, no kit is evaluated in its context, and its render is
`interpreter.runSceneApp`:

1. the image node's hints are offered (the size the picture is wanted at);
2. the app's `get()` runs and its value is set as the image (an app that
   throws gets its error painted there, with the `interpreter:setField:error`
   line);
3. the hints are withdrawn and the image node draws.

The log lines, the node ids in them and the debug profile's two node lines
are those of the same scene written as its graph. `test_scene_app.nim` holds
the two together: a scene's direct render against a second instance of it on
the program of its graph (pixels, log lines, profile), and every offline
sample that could be written as one app (87) against itself as it stands.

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

## What is not there yet

Nothing writes or sends this form yet. The first runtime that reads it is
the release after 2026.12.2; a runtime before it reads such a scene as one
with no nodes and draws nothing. So, in this order:

1. this runtime, in a release;
2. both planes hold a scene that is one app as it is written (no nodes),
   the editor, the scene AIs and the samples write it, and a runtime from
   before step 1 is sent the graph it stands for: the one place a graph is
   made from an app;
3. the samples that could be one app are written as one.
