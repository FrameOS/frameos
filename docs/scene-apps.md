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

The scene reader (`interpreter.readScene`, every host) turns such a scene
into that graph as it reads it (`sceneAppGraph`; the graph is one constant
text in `frameos/src/frameos/scene_app.nim`), and everything after the
reader runs it as it runs any graph: the same program, the same node ids in
an error's log line, the same picture. There is no second way to render.

The runtime's four readers of a scene's raw JSON ask `sceneNodes` /
`sceneEdges` instead of `scene{"nodes"}`: the cloud's guard and the hub
client's check of a pushed set, the apt packages a setup installs, and the
scene store's check for red permissions.

## What is not there yet

Nothing writes or sends this form yet. The first runtime that reads it is
the release after 2026.12.2; a runtime before it reads such a scene as one
with no nodes and draws nothing. So, in this order:

1. this reader, in a release;
2. both planes, the editor, the scene AIs and the samples hold and write
   scenes this way, and still send every frame the graph;
3. the planes send the short form to a frame whose runtime reads it.
