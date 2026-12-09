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
| a code node, its arguments by name, `state`, `args`, `context` | the snippet as it is, in a function of those names; its value in its output's type (what it leaves undefined is null: "null" as text), the type's zero when it throws |
| a snippet written on an edge (`code/…`) | the snippet, `null` when it throws |
| an app of the scene's own feeding a field | its module's `get`, called with its node's config: the config.json defaults under what the node set, each in its field's type, the wired inputs over them |
| the same app after an event | its `run` |
| an app with `events` of its own, or an `init()` | forwarded from the scene's `onEvent` and `init()` |
| `render/image`, the one node of a scene that draws | its picture is the scene's (returned from `get()`, so a UI keeps its handlers) |
| its `placement` (`cover`, `contain`, `stretch`, `center`; set or wired) | handed to the app that makes the picture, see below |
| more than one node that draws | each draws in its room, in order: "More than one picture" below |
| `render/split`, its cells and its one flow for every other cell | each cell's flow run in a room of the canvas, by the Split app's own arithmetic (margins, gaps and ratios, a cell a whole number of the panel's pixels and the last one what is left); the app in a cell is told the cell's size and its `loopIndex` |
| `render/color`, `render/gradient`, `render/svg` | a fill, an `<svg>` of one `linearGradient`, the markup as it is (`frameos.svg`), each the size of its room |
| `render/text` | the text as the app's own UI: "Text" below |
| a scene node | `<Scene id>`, the node's config and wired inputs its props |
| `data/downloadImage` | `frameos.fetchImage(url, { fit })` with the image node's placement; one that fails is its error drawn as a picture, as the app answered |
| `data/downloadUrl` | `frameos.httpRequest`; one that fails is the error's words as the text, as the app answered |
| `logic/ifElse`, its `thenNode` / `elseNode` | `if` / `else` around their flows |
| `logic/setAsState`, `logic/nextSleepDuration`, `logic/breakIfRendering` | `frameos.setState`, `frameos.setNextSleep`, a throw while `get()` runs |
| `data/parseJson`, `data/prettyJson`, `data/log` | `JSON.parse`, `JSON.stringify`, `frameos.log` |
| a dispatch node | `frameos.dispatch(event, payload)` |
| a node's cache (seconds, an expression, its inputs) | `G.cached`: the value kept in the module while those say it is good |
| a node of a flow whose wired inputs could not be made | `G.step`: a log line, the node left out, the flow goes on |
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

### More than one picture

A scene that is one app returns one picture. A graph draws as many as it has
nodes that draw, each over what is there, each in its place: the whole
canvas, or a split's cell. The app does the same with the public API and no
canvas of its own (`paint` in the helpers):

- a node draws in a **room**, `[x, y, width, height]` in the panel's pixels:
  the canvas, a split's cell, a cell of a split inside a cell. An app run in
  a room is told its size as its canvas (`context.imageWidth` /
  `imageHeight`), as the Split app told it;
- what is drawn waits in a list, in the order it was drawn, and at the end
  of the render the list is the scene's picture. One picture over the whole
  canvas is returned as it is. SVG markup and fills alone are one SVG
  document, each a nested `<svg>`, a viewport that clips, at its room.
  Anything else is one UI, each picture a box placed at its room that clips
  (markup beside a UI is read into elements, `G.xml`, the one place SVG text
  is parsed);
- once a photo is in the canvas nothing waits. A fetch is given its room as
  the `box` it decodes into (a picture the app holds goes through
  `frameos.placeImage`), what was drawn before it is drawn around its room,
  and what comes after is drawn over the canvas (`frameos.draw`).

The painter is 5 KB of text a device parses at every scene start, so only a
graph that needs it gets it (`painted` in the converter): one whose only
node that draws is a single `render/image` fed by an app of its own gets the
few lines that return that picture.

### Text

`render/text` is not the Text app's pixels. The node's text is a UI the app
builds and the UI layer sets (docs/jsx-ui.md), held to the Text app's
picture and not to its pixels (Tests). What is carried over:

- padding, position, vertical alignment and offsets: a flex column around
  one block of text;
- size, color and font, and the caret styling
  (`^(64,#ff0000,underline,Font.ttf,reset)`): a `<span>` for each run of one
  style;
- the lines: `leading-[1.149]` is the built-in face's line, and a line after
  one of another size is moved by what a line has under its letters (0.203
  of the size), because the Text app stood a line its own height under the
  one before and CSS gives each line a box of its height;
- the line around the letters, `stroke-[Npx]` in whole pixels outside them:
  half the width on a host, where the Text app stroked the outlines, and the
  whole width, rounded up, on a device, where it grew them;
- `overflow: fit-bounds`: the Text app's search for the size, by
  `frameos.measure`: words whole where they can be at 40 % of the size, the
  text's end held against the box as the Text app held it. What it came to
  is kept for the next render of the same text in the same room;
- spaces as written, and an empty line as tall as the style it is in.

## What is not written yet

`graphToApp` refuses these, naming the node. Of the 83 graphs of
`e2e/scenes` and the 41 sample graphs as they were before every sample
became one app (main at 762d3d34e), 102 are written and 22 are not:

| Node | Graphs it holds back | What it is as an app |
|---|---|---|
| `render/image` with a placement other than the four (a corner, a side, `tiled`), an offset, a blend mode, a picture of its own to draw into (`inputImage`), or used for its value | 7 | `frameos.placeImage` for the placements and offsets; a picture handed on needs a canvas an app can draw into |
| `data/newImage` | 7 | the same: it is the picture others draw into |
| `data/localImage` | 6 | `listAssets` and `loadAssetImage` |
| `render/split`, `render/gradient`, `render/color`, `render/text` used for their value or drawing into a picture of their own | 5 | as `render/image` |
| `data/resizeImage`, `data/rotateImage`, `render/opacity` | 4 | `placeImage`, an `<svg>` around the picture |
| `data/qr`, `render/zoomPan` | 2 each | `frameos.qr`, `placeImage` |
| `data/rstpSnapshot`, `data/chromiumScreenshot` | 1 each | `videoFrame`, `screenshot` |

A graph can be in more than one row. Also refused: Render SVG with an offset
or a blend mode; Download Image with a state key for its metadata; a scene
node used for its value; a placement a field sets at run time to other than
the four (it throws at the render); an app of the category `render` run from
a flow; data that feeds itself and a flow that returns to a node it ran (the
program guards both at run time).

## What differs

- **Text is set again**, by the UI layer where the Text app called pixie's
  typesetter. Its letters are the same glyphs, a pixel or two from where
  they were. What can differ: a wrap by a word at the margin; a fitted size
  by a step of the search (renderTextOverflow's long text is a line
  shorter); the line around the letters (whole pixels of the one color,
  where a host's was a stroke with soft edges: it reads heavier); a line of
  another face than the built-in by a pixel or two (0.203 is the
  built-in's); a round panel's inset, which the Text app took and a UI does
  not.
- **SVG in a split's cells is one document.** The program rendered each
  cell's SVG into its part of the canvas; here they are viewports of one
  SVG. An edge pixel can differ by one level (weatherStacked: 2 or 3
  pixels a render).
- **A picture that could not be made.** The graph paints the error as the
  picture and goes on; the app goes on without it, logs it, and the scene
  paints the error only when nothing else was drawn. What follows in the
  flow (a caption, the next sleep) runs either way. Download Image answers
  its error as a picture in both: here the same words at the same size, set
  by the UI layer.
- **An input that could not be made.** The program logged it, left the
  field as it was and ran the node; the app logs it and leaves the node out
  (`G.step`). The flow goes on in both. A node's own work that throws in a
  render is the scene's painted error; the program logged it and showed
  what was drawn so far.
- **A downloaded text is a string.** Download URL handed an app whose field
  takes a stream (`byteIter`: the iCal app) the body as a file it read a
  line at a time, however long. `frameos.httpRequest` answers a string held
  to the JS fetch limit, so a feed over it fails and one under it is in the
  JS heap whole. No public call downloads to a stream; until one does, a
  long feed on an ESP32 is the reason not to send that frame the converted
  scene (below). Its error reads `HTTP 404: <body>`, without the reason
  phrase.
- **A scene beside a photo** in one render throws: a `<Scene>` is an element
  of a UI, and a UI drawn over a photo is drawn into it. A UI drawn over a
  photo loses its handlers for the same reason.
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
- **What was drawn before a photo**, inside the photo's room, is gone under
  `contain` and `center`, where the graph's photo left it showing around
  the picture.
- **The size of the text, and a QuickJS of its own.** The generated code
  (`app.ts` and `graph.ts`, without the graph's own apps) is parsed at every
  scene start, where the program's kit is bytecode in the image. Over the
  graphs of `e2e/scenes`: 4.2 KB at the median (1.0 to 6.4) for the 43 that
  return one picture, 15 KB at the median (6.8 to 25) for the 23 that
  paint, of which the painter is 5.0 KB and the text another 5.0. And a
  graph of built-in apps alone ran no JavaScript: as an app it is a scene
  with code, with an interpreter of its own.

  **On a board** (a reTerminal E1002: ESP32-S3, 8 MB of PSRAM, Spectra 6,
  800x480; an image of this branch with the graph's runtime in; each scene
  put over the console in both forms, switched to from a scene with no
  JavaScript, six times each in turn; the render line's scene time in ms,
  medians, without the 475 ms of dither and pack every render has in both):

  | Scene | Graph, start | App, start | Graph, again | App, again | PSRAM the app takes |
  |---|---|---|---|---|---|
  | black (one fill, no JavaScript) | 38 | 118 | 25 | 67 | 103 KB |
  | jsxDvd (one JSX app: the control) | 201 | 202 | 142 | 143 | 2 KB |
  | renderTextRich (one text) | 104 | 385 | 78 | 161 | 208 KB |
  | renderTextPosition (a split, nine texts) | 724 | 1,150 | 570 | 733 | 243 KB |
  | dataClock | 506 | 738 | 120 | 304 | 62 KB |
  | logicSetAsState | 320 | 505 | 164 | 262 | 97 KB |
  | weatherStacked (a split of SVG apps) | 2,210 | 2,394 | 1,608 | 1,630 | none |

  A graph that already ran an app of its own costs what it did. One of
  built-in apps alone starts 80 to 430 ms later and takes 100 to 240 KB of
  PSRAM for its interpreter, and a render with text is 40 to 180 ms more.
  Nothing crashed, ran out of memory or lost an interpreter. The phases of
  renderTextRich's start (385 ms; they nest and do not add up): the app
  prelude 13, the compile 72, `init` 99, `get()` 61, raster 95, the panel's
  automatic fit 77 (below). Of its next render (161): `get()` 23, raster
  46, the fit 78. The graph's 104 and 78 are nearly all the Text app. A
  frame on battery that sleeps deeply starts its scene at every render, so
  there the start is the render.

  The same starts on a host (x86, `-O3`, microseconds): black 99 and
  1,435, renderTextRich 553 and 2,605, renderTextPosition 2,082 and 5,950,
  jsxDvd 1,747 and 1,765. About 0.1 ms a KB of helpers there, and 56 to
  250 times that on the board.

  What would take most of it back: the helpers as a kit in the image
  (bytecode, read once a context, as the program's kit is) for the compile
  and `init`, and text and the split as natives a module calls, as
  `docs/greenfield.md` step 1.7 has them, for the rest and for the Text
  app's own pixels.
- **The panel's automatic fit** (`colors.autoFit`) is applied to a picture
  a scene's app returns, and so to the whole of a converted scene's, where
  the graph's text, fills and gradients were drawn without it. On a
  palette panel that is 77 ms a render on the E1002, and a few stray
  palette colors at the edges of letters (renderTextRich: 3,528 of 384,000
  pixels on the Spectra 6). A host test has no palette and does not see
  it.

## Tests

- `docs/graph-to-app-fixtures.json`: 36 graphs, one or more for every row of
  the table above, each with the events it is sent (and the scenes its scene
  nodes name), and 9 graphs that are refused with the kinds their problems
  name. Written by `frameos/tools/generate_graph_to_app_fixtures.py`, where
  a case's apps read as code.
- `frameos/src/frameos/tests/test_graph_to_app.nim` runs the converter in
  QuickJS and each written graph both ways, on its program and as its app:
  the same picture at every render, the same state after every step, the
  same sleep asked for. Photos are answered at the download seam as a host
  decodes and as a device does (into the canvas, under the fit asked for),
  and every other request by the test's own web (`httpRequestSeam`, a seam
  of the HTTP client that exists in a test build alone): a text, a picture,
  a 404.
  "The same picture" is one of three rules, and the test says which a graph
  was held to:
  - **the same pixels**, for every graph but the two below;
  - a graph with `render/text`, or one that draws an error in words: **every
    32-pixel tile's mean color within 20 levels**, and the picture not
    blank. Text set again never matches to the pixel, so this is a guard
    against what is wrong, not a measure of what is the same: the fixtures
    and all but two scenes of the tree are 8 levels apart at most
    (renderTextPosition 10, for the line around its letters;
    renderTextOverflow 15, a long text fitted a step apart), a missing line
    was 28, a line of 64 pixels 13 to the side 36, a line 10 too high 36.
    It does not see a line of 40 pixels 8 to the side, or small text a
    tenth smaller on a small canvas (4 to 16; the same on the scenes of the
    tree is up to 76). What a fixture is for, it was broken to check: the
    fit, the alignment, the padding, the carets' colors, the line around
    the letters, a line after one of another size and the spaces between
    two styles each have one that fails without them;
  - a graph with `render/split` and no text: **no pixel more than one level
    off**.
  Then every graph of `e2e/scenes`, with no network: **66 of 83 are
  written: 51 draw the picture their program draws to the pixel, 13 have
  text and draw the same picture by the second rule, 2 are a split's SVG
  cells by the third.** A graph and its app must fail alike: the one logs an
  error when the other does.
  `FRAMEOS_GRAPH_TO_APP_SCENES=<dir>` adds a folder as a report, on the
  network as it is, and `FRAMEOS_GRAPH_TO_APP_SHOTS=<dir>` keeps both
  pictures of every render that differs. Of the 41 former sample graphs 36
  are written: 6 the same pixels, 9 the same picture with text, 10 that
  fetch a random photo (no two renders of the graph alike; a small gallery
  now and then picks one picture three times running, and is the same
  pixels then), 10 that fail as their graph fails (no key, a refused
  request), and Wikimedia Commons, 5 pixels of 153,600 one level off (a UI
  drawn into a photo where the image node blended a picture of it over).
- `cloud/apps/auth-web/src/test/shared-spa/graph-to-app-fixtures.test.ts`
  runs it as the SPA does: what it makes is a one-app scene by
  `sceneAppKey`, passes `sceneAppConfigProblem`, keeps every file of every
  app and leaves the graph it was handed alone.

## What comes after

In the order `docs/greenfield.md` step 1.7 gives:

1. the nodes in the table above: 22 graphs of 124, most of them for a
   picture handed from one node to the next, which needs a canvas an app can
   draw into; and a download to a stream, for a feed longer than memory;
2. both planes and the store send a runtime that reads these calls the
   converted scene (as retired apps are converted,
   [retired-apps.md](retired-apps.md)), an older one the graph;
3. a frame's own stored graphs are converted at a required upgrade stop
   ([upgrade-stops.md](upgrade-stops.md)), by this file in its QuickJS;
4. the graph's runtime leaves the image.
