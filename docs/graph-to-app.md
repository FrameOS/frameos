# A graph written as an app

A scene is either one app (`"app": "<key>"`, [scene-apps.md](scene-apps.md))
or a graph of nodes and edges that the runtime compiles to a program
([scene-compiler.md](scene-compiler.md)). `graphToApp(scene)` writes the
second as the first: the same scene with no nodes, its `app` an app made from
what the nodes and edges said, calling the public `frameos` API as any app
does. It is what `docs/greenfield.md` calls **the lowering** (step 1.6's
proposal, step 1.7's route), and the way the graph's runtime (175 KB of the
ESP32 image) can leave a frame without the graphs people have going with it.

"Lowered" in scene-apps.md is the other direction: a one-app scene as the
three nodes a runtime before 2026.12.3 reads.

**Nothing calls it yet.** No plane converts a scene at a save or a push, the
editor has no button for it and a frame converts nothing. This is the
converter and the proof that what it makes draws the same; sending frames
converted scenes is the step after (below).

## One file, run anywhere a scene is

`frontend/src/utils/sceneGraphToApp.ts` imports nothing and uses no syntax
the frame's QuickJS does not parse, so it is one copy for the editor, the
cloud, a backend (through the node it already renders with) and a frame:
`test_graph_to_app.nim` runs that file as a JS app on the runtime under
test.

```ts
const { scene, problems, notes } = graphToApp(graph)
```

- `scene`: the graph's scene as one app, or `null`;
- `problems`: why not, one per node that has no way to be written yet
  (`node` its id, `kind` an app's keyword or the node's type, `message`). A
  graph is written whole or not at all;
- `notes`: what an owner may want to know of a conversion (nodes left out
  because nothing reached them, a module given the graph's `frameos`).

What it reads of an edge, the order inputs are set in, a code node's
arguments and what the seven small built-in apps do are
`scene_compiler.nim`'s rules; the two are held together by running every
graph both ways (Tests).

## What it makes

```
config.json           the app: its events, the permissions and settings of the graph's apps
app.ts | app.tsx      the nodes and edges: a function a node, and get / init / onEvent
graph.ts              the helpers this scene needs, and no others
apps/<keyword>/…      each JS app of the graph, a module, every file as it was
```

For a `render` event, the scene's own `pixelToys` app with `seed` set, and
`render/image`:

```ts
import * as G from './graph'
import * as pixelToys from './apps/pixelToys/app'

// (pixelToys)
const config_2 = G.config({ seed: '666' }, { seed: 'integer' })
const value_2 = (fit) => G.call(pixelToys, 'get', G.node(2, 'pixelToys', 'data', config_2), fit)

// (render/image)
function flow_3() {
  G.image('stretch', value_2)
}

export function get(app, context) {
  return G.render(app, context, () => {
    flow_3()
  })
}
```

It is `app.tsx` when any app of the graph is `.tsx` or `.jsx` (its UI is
laid out at the render scale), and a `.ts` app beside one is handed the
canvas in the panel's pixels, as it was (`G.panel`).

| In the graph | As an app |
|---|---|
| a `render` event and its flow | `get()`: the flow's functions in turn, the picture they made returned |
| any other event, its filters (`config`, `label`) | the name under `events` in config.json, a case in `onEvent`, `G.match` on the payload; what the flow throws is a log line |
| an `init` event | `init()` |
| a state node | `app.state.<name>`, read as its field's type (`G.typed`) |
| a code node, its arguments by name, `state`, `args`, `context` | the snippet as it is, in a function of those names; its value in its output's type, the type's zero when it throws |
| a snippet written on an edge (`code/…`) | the snippet, `null` when it throws |
| an app of the scene's own feeding a field | its module's `get`, called with its node's config: the config.json defaults under what the node set, each in its field's type, the wired inputs over them |
| the same app after an event | its `run` |
| an app with `events` of its own, or an `init()` | forwarded from the scene's `onEvent` and `init()` |
| `render/image` | its picture is the scene's (returned from `get()`, so a UI keeps its handlers); a UI or an SVG after a photo is drawn over it (`frameos.draw`), a UI after a UI is a layer above it |
| its `placement` (`cover`, `contain`, `stretch`, `center`; set or wired) | handed to the app that makes the picture, see below |
| `logic/ifElse`, its `thenNode` / `elseNode` | `if` / `else` around their flows |
| `logic/setAsState`, `logic/nextSleepDuration`, `logic/breakIfRendering` | `frameos.setState`, `frameos.setNextSleep`, a throw while `get()` runs |
| `data/parseJson`, `data/prettyJson`, `data/log` | `JSON.parse`, `JSON.stringify`, `frameos.log` |
| a dispatch node | `frameos.dispatch(event, payload)` |
| a node's cache (seconds, an expression, its inputs) | `G.cached`: the value kept in the module while those say it is good |
| a node nothing reaches | left out (a note says how many) |

### A picture's placement

In a graph the image node offers its canvas and its placement to the app
that feeds it, and a photo the app fetches is decoded straight into the
canvas under that placement (an ESP32 holds no second picture). An app says
its own: `frameos.fetchImage(url, { fit })`. So the app made here hands the
node's placement down. A module whose code fetches a picture or remembers a
value gets one line at the top of its files,

```ts
import { frameosFor as __frameosFor } from '../../graph';const frameos = __frameosFor(3);
```

and through that `frameos`:

- `fetchImage` and `loadAssetImage` without a `fit` of their own, and not
  kept, get the `fit` of the image node the module is feeding (only while
  that node's own producer runs: an app further up the wires fetches as
  before). `stretch` is not said: it is what the render of a scene that is
  one app offers a fetch already, so the module gets the picture exactly as
  the graph handed it over;
- `remember` and `recall` are the module's own (`3:key`), as each app of a
  graph had its values apart.

Nothing else of an app's code is touched, and nothing is parsed: the line
shadows a name. A file that declares `frameos` itself is refused. A picture
that comes back at another size than the canvas (one the app kept) is
placed with `frameos.placeImage`.

## What is not written yet

`graphToApp` refuses these, naming the node. Counted over the 83 graphs of
`e2e/scenes` and the 41 sample graphs as they were before every sample
became one app (main at 762d3d34e):

| Node | Graphs it is in | What it is as an app |
|---|---|---|
| `render/split` | 34 | a flex grid of `<Scene>` for scenes, a `box` for a photo, a nested `<svg>` for an SVG app (scene-apps.md) |
| `render/text` | 19 | the app's own text: a new drawing, not the Text app's pixels |
| `render/color`, `render/gradient`, `render/svg`, `data/newImage` | 9 | an `<svg>` |
| `data/downloadUrl` (and `data/downloadImage`, in none of them) | 4 | `frameos.fetchText`, `fetchImage` |
| `data/localImage` | 3 | `listAssets` and `loadAssetImage` |
| `data/qr`, `render/zoomPan`, `data/rstpSnapshot`, `data/chromiumScreenshot` | 4 | `frameos.qr`, `placeImage`, `videoFrame`, `screenshot` |
| a scene node (only under a split, in these) | | `<Scene id>` |

Also refused: `render/image` with an offset, a blend mode, a picture of its
own to draw into, or used for its value; a placement other than the four
(one a field sets at run time throws at the render); an app of the
category `render` run from a flow; data that feeds itself and a flow that
returns to a node it ran (the program guards both at run time).

## What differs

- **A picture that could not be made.** The graph paints the error as the
  picture and goes on; the app goes on without it, logs it, and the scene
  paints the error only when nothing else was drawn. What follows in the
  flow (a caption, the next sleep) runs either way.
- **A render's flow that throws** anywhere else is the scene's painted
  error; the program logged it and showed what was drawn so far.
- **Log lines** are the app's (`frameos.log`, `frameos.error`): the
  program's own events (`interpreter:setField:error`,
  `runEvent:noListenerMatched`, a node id on a code node's console) are not
  made.
- **A node's cache** goes when the scene's interpreter goes (a frame that
  sleeps deeply starts each render without it, as it started without the
  program's), and never holds a picture the runtime keeps for one render:
  such a node is made again each time.
- **`init`** runs when the interpreter starts, which on a frame short of
  memory can be more than once a scene.
- **A photo an app draws inside a UI of its own**, under an image node set
  to cover, contain or center: a device decodes it into the canvas under
  that placement, in the graph and in the app. A host handed the graph's
  app the photo at its own size; it gets it placed now, as a device does.
  (Under `stretch`, the default, nothing differs anywhere.)
- **A UI drawn over a photo** is drawn into the photo, where the image node
  blended a picture of it over: an edge pixel can differ by one level
  (Wikimedia Commons: 5 pixels of 153,600).
- **Text.** 4.4 KB of generated code a scene at the median (1.2 to 6.6 over
  the graphs of `e2e/scenes`), parsed at every scene start where the
  program's kit is bytecode in the image. Not measured on a board.

## Tests

- `docs/graph-to-app-fixtures.json`: 18 graphs, one or more for every row of
  the table above, each with the events it is sent, and 7 graphs that are
  refused with the kinds their problems name. Written by
  `frameos/tools/generate_graph_to_app_fixtures.py`, where a case's apps
  read as code.
- `frameos/src/frameos/tests/test_graph_to_app.nim` runs the converter in
  QuickJS and each written graph both ways, on its program and as its app:
  the same pixels at every render, the same state after every step, the
  same sleep asked for. Photos are answered at the download seam as a host
  decodes and as a device does (into the canvas, under the fit asked for).
  Then every graph of `e2e/scenes`, with no network (a picture one fetches
  is the test's): **43 of 83 are written, and every one draws the picture
  its program draws, to the pixel.** A graph that logs an error fails the
  test: two failures alike compare nothing.
  `FRAMEOS_GRAPH_TO_APP_SCENES=<dir>` adds a folder as a report, on the
  network as it is. Of the 41 former sample graphs 14 are written: 2 the
  same picture, 8 that fetch a random photo (no two renders of the graph
  alike), 3 that fail as their graph fails (no key), Wikimedia Commons as
  above.
- `cloud/apps/auth-web/src/test/shared-spa/graph-to-app-fixtures.test.ts`
  runs it as the SPA does: what it makes is a one-app scene by
  `sceneAppKey`, passes `sceneAppConfigProblem`, keeps every file of every
  app and leaves the graph it was handed alone.

## What comes after

In the order `docs/greenfield.md` step 1.7 gives:

1. the nodes in the table above, most of the 67 graphs held back being
   `render/split` and `render/text`;
2. both planes and the store send a runtime that reads these calls the
   converted scene (as retired apps are converted,
   [retired-apps.md](retired-apps.md)), an older one the graph;
3. a frame's own stored graphs are converted at a required upgrade stop
   ([upgrade-stops.md](upgrade-stops.md)), by this file in its QuickJS;
4. the graph's runtime leaves the image.
