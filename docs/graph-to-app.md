# A graph written as an app

A scene is one app (`"app": "<key>"`, [scene-apps.md](scene-apps.md)). A
scene of nodes and edges is how scenes were made before that, and how the
editor still draws one, but since 2026.12.4 **no runtime runs a graph**: the
compiler that made a program of one, its natives, the planner, the node
cache and the built-in Nim apps that only a graph ran are out of the tree
("What went"). `graphToApp(scene)` writes a graph as the scene it has to be
to run: the same scene with no nodes, its `app` an app made from what the
nodes and edges said, calling the public `frameos` API as any app does. It
is what `docs/greenfield.md` calls **the lowering** (step 1.6's proposal,
step 1.7's route), and why the graph's runtime could leave a frame without
the graphs people have going with it. A graph that is exactly the three
nodes a scene that is one app stands for is written as that scene, its app
as it was ("A graph that is one app").

"Lowered" in scene-apps.md is the other direction: a one-app scene as the
three nodes a runtime before 2026.12.3 reads.

**A graph is written wherever it is met**: by both planes for what they
send ("Sent to a frame"), by a frame for the graphs it holds ("Written on a
frame"), and by the runtime itself when a scene of nodes starts that
nothing wrote before ("A graph that starts"). What a plane stores stays the
graph its owner draws: no plane converts a scene at a save and the editor
has no button for it.

## One file, run anywhere a scene is

`frontend/src/utils/sceneGraphToApp.ts` imports nothing and uses no syntax
the frame's QuickJS does not parse, so it is one copy for the editor, the
cloud, a backend (through the node it already renders with) and a frame,
whose runtime carries it ("Written on a frame"): `test_graph_to_app.nim`
runs that file as a JS app on the runtime under test.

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
arguments and what the seven small built-in apps do were the rules of the
compiler that ran graphs (`scene_compiler.nim`, in the tree until
2026.12.4). The two were held together by running every graph both ways
while there were two; what holds the converter since is the record of that
(Tests).

## What it makes

```
config.json           the app: its events, the permissions and settings of the graph's apps,
                      and `written`: what it was written from ("Sent to a frame")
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
| an app with `events` of its own, or an `init()` | forwarded from the scene's `onEvent` and `init()`: an event by name to the apps that name it, every event to an app that lists `"*"`, whose names stay beside the `"*"` in config.json (motion and the old names are heard by name alone). A module without the function its node calls (`get`, `run`, `onEvent`) says so once, as the runtime says it of an app |
| `render/image`, the one node of a scene that draws | its picture is the scene's (returned from `get()`, so a UI keeps its handlers) |
| its `placement` (`cover`, `contain`, `stretch`, `center`; set or wired) | handed to the app that makes the picture, see below |
| its other placements (a corner, a side, `tiled`), its `offsetX` / `offsetY` and its `blendMode` (set or wired) | `frameos.placeImage(target, picture, { fit, offsetX, offsetY, blend })`: the Render Image app's own code, "Pictures handed on" below |
| `data/newImage`, and the flow it draws into its picture (`renderNext`) | `frameos.picture({ width, height, color, opacity })`, the flow run with that picture as its canvas |
| a node that draws (`render/image`, `split`, `color`, `gradient`, `svg`, `text`) asked for its picture, or handed one to draw into (`inputImage`) | the same call into that picture, or into a clear one as large as the room that asks; Text handed none answers `frameos.text(options)`, its letters cropped |
| `data/resizeImage`, `data/rotateImage` | `frameos.placeImage` into a `frameos.picture` of the size asked for; `frameos.copyImage(picture, { rotate })` |
| `data/qr` | `frameos.qrImage(text, { module or size, padding, colors, radii, link, keep })`: the QR Code app's own picture; the frame's own address is the runtime's to write (`link`): "A QR code, a camera, a web page" below |
| `data/rstpSnapshot` | `frameos.videoFrame(url, { whole: true, timeout })`: one frame at the stream's own size, for the image node to place; the app asks for no permission |
| `data/chromiumScreenshot` | not written: a web page needs a browser on the frame, and no app has one ("What is not written") |
| `render/opacity` | from a flow `frameos.fade` over its room; asked for its picture `frameos.copyImage(picture, { opacity })` |
| more than one node that draws | each draws in its room, in order: "More than one picture" below |
| `render/split`, its cells and its one flow for every other cell | each cell's flow run in a room of the canvas, the rooms `frameos.splitBox`'s: the Split app's own arithmetic (margins, gaps and ratios, a cell a whole number of the panel's pixels and the last one what is left); the app in a cell is told the cell's size and its `loopIndex` |
| `render/color`, `render/gradient`, `render/svg` | `frameos.clear` in the room; an `<svg>` of one `linearGradient`, and the markup as it is, drawn there by `frameos.draw` |
| `render/text` | `frameos.text` in the room, the Text app's own code: "Text" below |
| a scene node | `<Scene id>`, the node's config and wired inputs its props |
| `data/downloadImage` | `frameos.fetchImage(url, { fit })` with the image node's placement; one that fails is its error drawn as a picture, as the app answered |
| `data/downloadUrl` | `frameos.httpRequest`; one that fails is the error's words as the text, as the app answered. Into fields that take a stream (`byteIter`: the iCal app) it is `frameos.fetchStream`, and the body is never a string |
| `logic/ifElse`, its `thenNode` / `elseNode` | `if` / `else` around their flows |
| `logic/setAsState`, `logic/nextSleepDuration`, `logic/breakIfRendering` | `frameos.setState`, `frameos.setNextSleep`, a throw while `get()` runs |
| `data/parseJson`, `data/prettyJson`, `data/log` | `JSON.parse`, `JSON.stringify`, `frameos.log` |
| a dispatch node | `frameos.dispatch(event, payload)` |
| `render/zoomPan` | `G.zoomPan`: where the view is, by the app's own arithmetic, drawn with `frameos.placeImage` and a `part`: "A view that moves over a picture" below |
| a node's cache (seconds, an expression, its inputs) | `G.cached`: the value kept in the module while those say it is good; a picture kept by the runtime for as long: a photo as it is fetched (`keep`, or decoded `into` a picture of its room's size), any other picture the node made as it is (`frameos.keepImage`): "A cached photo" below |
| a node of a flow whose wired inputs could not be made | `G.step`: a log line, the node left out, the flow goes on |
| a node nothing reaches | left out (a note says how many) |

### An app that several nodes run

Its files are written once, one module, and every node calls it with an
app object of its own (`G.node`: its number, its name, its config): the
former Weather sample's six panels are one copy of its 60 KB panel, a 105 KB
app where a copy a node made 412 KB. In the graph each node had a module of
its own, so the converter writes one a node (`apps/<keyword>_2/…`) where a
node may need it:

- its code fetches a picture or remembers (`fetchImage`, `loadAssetImage`,
  `remember`, `recall`): its `frameos` is its node's, the image node's
  placement and its own values (`frameosFor`);
- its top level keeps a value: a `let` or a `var` (exported or not) at the
  start of a line of its code, comments aside: a count, the last answer.

An object or a `Map` at its top level (a table of glyphs filled once, a
cache by key) is the module's, and so its nodes'. The graphs of the tree,
of the former samples and of the bench boards' sets that run an app in more
than one node (Weather's panel, the typographic clock's clock, the calendar,
the chart) all write it once, and each draws what it drew: the 83 graphs of
`e2e/scenes`, written by the converter before and after, rendered the same
288 pictures byte for byte as a host and as a board, and
test_graph_to_app.nim ("an app that several nodes run") holds a module two
nodes share to the pixels of a module each. A board asks room for an app's
copies only where the converter may write them (`graphAppBytes`, "Written on
a frame").

### A graph that is one app

A graph that is exactly the three nodes a scene that is one app stands for
([scene-apps.md](scene-apps.md) "The graph it stands for": `sceneAppNodes`
/ `sceneAppEdges`, which `test_scene_app.nim` holds to the same pixels and
log lines) is written as that scene: its `app` the app's key, its `apps`
that one app as it was, no helpers and no glue, and everything else of the
scene (`settings`, `fields`, `eventMap`, …) as it was; its fields are the
scene's, read as `app.state`, as they were. This is the one place anything
takes a graph for one app by its shape (the owner's call, 2026-12-10): the
converter's alone, never a runtime's or a plane's, and exactly, by what the
graph does as the converter reads it (`standsForOneApp`):

- a `render` event, the app and `render/image`, and no other node: the
  event's data its keyword alone, the app's its keyword and an empty config,
  the image node's `placement: "stretch"` and a `blendMode` of `normal` or
  none (the same node: the converter blends nothing for either);
- `render` → image (`next` → `prev`) and app → image (`fieldOutput` →
  `fieldInput/image`), and no other edge;
- the ids, the places on the diagram and the edges' types are the editor's
  and count for nothing; a node's `name` counts (it is in every log line of
  the app, `nodeName`), and so does anything else on a node's data.

Of the SenseCAP Indicator's 25 saved graphs, 16 are such a scene (the
desktops' bars, Windows 98, the Scene store, the JSX samples), each about
5 KB of helpers and glue lighter; Form showcase's app node has a name, and
it stays a written graph. With apps written once too, that set is 660 KB
written where it was 739 KB (the graphs themselves are 649 KB). Six cases
of the corpus and 24 graphs of `e2e/scenes` are such scenes, and replay the
record and render the same pictures. Such a scene says nothing of itself
(no `written`: it is the app as it was), so a plane that reads it back
finds it by the scene it sends, which is the same (`exact` in
`frame_sync.py`), and it is in no sum of the corpus.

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

A scene that is one app returns one picture; one whose render draws nothing
returns the canvas of the render as it is given, the scene's background
(`frameos.canvas()`: nothing is rasterized or fitted for it). A graph draws
as many as it has nodes that draw, each over what is there, each in its
place: the whole canvas, or a split's cell. The app does the same into the canvas of the
render, `frameos.canvas()`, with the calls the built-in apps are made of
(docs/jsx-ui.md "The canvas of the render"; `paint` in the helpers):

- a node draws in a **room**, `[x, y, width, height]` in the app's pixels:
  the canvas, a split's cell (`frameos.splitBox`), a cell of a split inside a
  cell. An app run in a room is told its size as its canvas
  (`context.imageWidth` / `imageHeight`), as the Split app told it;
- what a built-in node draws goes into the canvas at once, in the order of
  the flow, by the call that is that node: a fill (`frameos.clear`), text
  (`frameos.text`), SVG (`frameos.draw`), a photo (a fetch given the room as
  the `box` it decodes into; a picture the app holds, through
  `frameos.placeImage`). The SVG an app made is drawn in its room the same
  way;
- a UI an app returned as JSX, and a scene node's `<Scene>`, are not drawn
  there. They wait, and at the end of the render they are what `get()`
  returns, each in a box at its room: the runtime draws a UI returned by an
  app that painted over its painting. So a UI keeps its handlers and a scene
  its own rhythm, beside text and photos;
- a waiting UI that a later node draws over (their rooms meet) is drawn into
  the canvas first, as the graph drew it, and its handlers are gone. A scene
  cannot be drawn so: such a graph throws at the render;
- a render's one picture over the whole canvas (the photo, the UI) is
  returned as it is, and no canvas is taken.

The panel's automatic fit (`colors.autoFit`) is where the graph had it: an
app that takes the canvas places the fit itself, so a picture is fitted in
its room as it is placed, and text, fills and gradients are left as drawn.

The painter is text a device parses at every scene start, so it comes in
parts, each only in a graph that uses it (`HELPERS`): the rooms and the
render, 2.6 KB; the waiting pictures, 1.3 KB, with an image node or a scene;
the cells, 1.3 KB, with a split; text, 0.8 KB. A graph whose only node that
draws is a single `render/image` fed by an app of its own gets none of it
(`painted` in the converter): the few lines that return that picture.

### Text

`render/text` is `frameos.text(canvas, { … })` in the node's room: the Text
app's own code (`utils/text.nim` `drawTextIn`, which is that app's `run`),
so its pixels are the graph's. The typesetter, the search for a size that
fits, the line around the letters, the carets' styles and a round panel's
inset are not written a second time anywhere. The node's fields are read as
the app read them (`G.read`: a number out of a string, the config.json
default for what is unset), and the runtime keeps a text's layout while the
text, its options and its room stay the same, as the app kept its own. A
node with no text draws nothing and takes no canvas for it.

### Pictures handed on

A graph hands pictures from node to node: a New image is filled, a split
draws into it, an image node places another picture in it under a mask, and
the result is placed in the canvas at a corner. As an app each of those is
the built-in app's own code, called (docs/jsx-ui.md "The canvas of the
render"), so the pixels are the graph's and no rule is written a second
time:

- **A picture of the app's own** is `frameos.picture({ width, height, color,
  opacity })`: the New image app's (`utils/image.nim` `filledImage`). It
  lives for the render. `G.into(picture, flow)` makes it the canvas while a
  flow runs, its whole the room, so every node of that flow draws there
  with the calls it draws into the canvas with (`G.fill`, `G.text`,
  `G.split`, …); a UI drawn there is drawn at once, since a picture keeps
  no handlers.
- **A node that draws, asked for its picture** (wired into another node's
  field) draws into the picture wired into its `inputImage`, or into a
  clear one as large as the room it is asked in (`G.blank`), as the app's
  `get()` did. From a flow a node never read its `inputImage`, and neither
  does the app.
- **Render Image** places with `frameos.placeImage(target, picture, { fit,
  offsetX, offsetY, blend, box })`, which is the app's
  `utils/place_image.nim`: all thirteen placements, the offsets, all twenty
  blend modes, and the automatic fit on the rectangle it drew. The
  placement arithmetic the helpers carried in JavaScript for `cover`,
  `contain` and `center` is gone with it. A photo an app fetches under one
  of those four, with no offset and no blend mode, is still decoded
  straight into its room; under an offset or a blend mode it is fetched as
  a picture of its own and placed, and SVG or a UI there is drawn into a
  picture first (`G.pictureOf`).
- **Resize, rotate, opacity**: `G.resize` places into a picture of the size
  asked for (unfitted: `autoFit: false`, as the app left it for the node
  that shows it), `frameos.copyImage(picture, { rotate })` is the Rotate image
  app's `rotatedImage`, `{ opacity }` and `frameos.fade` the Opacity app's.
- **A cached node's picture is one picture for the render**: every node
  that takes it gets the same one, as the graph handed out the one its
  cache kept. That is one download where the helpers made one a taker, and
  it is what a graph that draws into a cached picture twice relied on (the
  mask scene of `e2e/scenes` does). It is kept for the cache's life, and
  what a node draws into it stays in it, as it stayed in the picture the
  graph's cache held ("A cached photo").
- **An image node with nothing wired** drew its error in words where the
  picture would be; so does the app (`G.noImage`).

### A folder's pictures

Local Image is `G.localImage`: JavaScript in the helpers over two calls
every app has, with no new native and nothing more in
an ESP32's image than what the calls were short of (below).
`frameos.listAssets` walks the folder (the same walk past hidden and junk
files the node made) and `frameos.loadAssetImage` decodes the photo: its
color profile applied, straight into its room under the image node's
placement, all twelve the node took. Around them, the node's own rules:

- **The order.** By name whatever its case, or at random: in rounds, every
  picture once before any comes again, each round in an order of its own
  that does not open with the picture just shown. A round has a seed, the
  seed gives each name a key, and the pictures show by rising key, so one
  that comes or goes moves no other. The search is of a picture's name from
  the folder, in lower case.
- **Where it is** is remembered (`frameos.remember`), so it outlives the
  interpreter: the next picture is the one after the picture shown last
  while that is still there, else the counter's, which a new folder or
  search starts again from the node's state key. At random the counter is the
  place in the round, the seed and the key shown last as one number: a frame
  that deep sleeps between pictures starts anew at each one and goes on in
  the round its state key says, and a new folder or search starts a new
  round. The numbers are the node's own, so a scene converted in the middle
  of a round stays in it. The counter and the photo's metadata (`path`, `filename`, `index`, `total`, `width`,
  `height`, `exif`, `exifSummary`) go into the state under the node's keys.
- **The same picture again.** A node whose cache still wants its picture
  gets the one it showed (`again` from `G.cached`: the program's
  `remakingCachedValue`), and so does a scene drawn again before it is due
  (`context.repainting`): nothing steps on, the counter and the metadata
  stay.

What the calls were short of, and have now (FrameOS 2026.12.3):
`loadAssetImage` takes the edge and corner placements as a `fit` and
answers the photo's EXIF with `exif: true`, as `fetchImage` does;
`assetSize` reads a file anywhere an app with `"files"` lists (the node left
out a file with nothing in it); `context.repainting`. Those are 208 bytes
of an ESP32's image (3,469,312: the EXIF reader shared by the node and the
call +233, `context.repainting` +39, the node's and the call's own code
smaller by what they share, −239), and the helper is 4 KB of a converted
scene's text. The node's Nim app, 8.6 KB of that image, left it with the
graph's runtime.

### A view that moves over a picture

Zoom & Pan is `G.zoomPan`: JavaScript in the helpers, and one call a frame.

- **Where the view is** at an instant is the app's own arithmetic, number
  for number: the phase from the time and the cycle's length, there and
  back (`pong`), the three easings, the FNV-1a hash that picks a random
  anchor and the corner Ken Burns drifts to (from the picture's size and
  the cycle's number: `Math.imul` is its 32-bit multiply), and the largest
  part of the picture in the room's shape over the zoom. A scene moves as
  it did.
- **It is drawn** by `frameos.placeImage(target, picture, { part, box, autoFit: false })`:
  the part stretched over the node's room by the bilinear draw the app
  used, nothing decoded and no second picture. Not fitted to the panel's
  colors, as the app left its view (`autoFit: false` is read without a
  `fit` too).
- **The size it asks** its photo for is the room's times the largest zoom
  the node states: "The size a photo is asked for", next.
- **The phase a scene keeps in its state** (`phaseStateKey`) is read once
  an interpreter and written at every frame, as the app did.
- **No picture** is the node's error in words in its room, and in the log.

### The size a photo is asked for

A photo that is not decoded straight into the room it is shown in was asked
for at a size: the program's planner (`planImageBounds`) handed the size of
the node that shows it up the chain of nodes between, and the photo node
decoded no more than that (a JPEG is scaled as it is read: a 12-megapixel
photo behind a resize to 200x100 never was 12 megapixels in memory). The
converter walks the same chain and writes the size into the app (`asks`),
and the helpers hand it to the photo node it is for (`G.asking`):

| From | The size |
|---|---|
| an image node | its room's |
| a view (Zoom & Pan) | its room's times the largest zoom the node states (the app's own 1.4 where it states none) |
| through a resize | the resize's own width and height |
| through a turn | the other way round for a quarter turn (90, 270), as it is for none or a half |
| through a view | times its largest zoom |

The photo node (Local Image, Download Image) answers with
`loadAssetImage` / `fetchImage` and `whole: true` at that size (FrameOS
2026.12.3): the picture whole, in its own shape, as small as still covers
it and never enlarged, which is the bounded decode the graph's node made.
No size is asked, and the photo comes as it is, where the program asked for
none: a photo wired straight into an image node (it is placed there by the
fetch itself, decoded into the room where the program decoded it there), a
size that is not the scene's as written (a wired width or zoom, a turn by
any other angle), a view that draws into a picture it is handed, and a
picture that is no photo node's own (a module sizes its own).

### A cached photo

A photo node's cache is on unless the scene turns it off (900 seconds), and
the graph's cache held the picture its node made between renders while
memory allowed. An app's picture lasts one render, so `G.cached` has the
runtime keep it:

- **A photo under `cover`**, at the room's size and in the canvas's format
  (`fetchImage` / `loadAssetImage` with `keep`): what the graph's cache held
  (a picture of its own of the canvas's size), drawn at each render as a
  copy. Rooms of one size share theirs (a split's cells: one fetch, the one
  photo in each).
- **A photo asked for at a size** (above: under a view, a resize, a turn),
  whole at that size: one picture for every node that asks so, the one the
  first asked for, as the graph's cache kept it.
- **A photo contained in its room, or stretched over it**: decoded once,
  under that fit, into a clear picture of the room's size
  (`frameos.picture`, and `into` on `fetchImage` / `loadAssetImage`,
  FrameOS 2026.12.3), which is kept as it is (`frameos.keepImage`) and
  drawn at every render as it is, a copy. It is what the graph's cache held
  there: its image node offered the producer a picture of the room's size
  and the fit, and drew what came back. Where a photo is not scaled as it
  is decoded (a download on a Raspberry Pi, a PNG with clear pixels), the
  photo is kept as it was decoded and the image node places it at every
  render, which is what the graph did there too. One picture for every node
  that takes it so, the one the first asked for.
- **A photo under any other placement** (centered, at a corner, tiled):
  whole, no larger than covers its room (`keep` with `whole` at the room's
  size), and the image node places it at every render
  (`frameos.placeImage`), as the graph's image node placed the picture its
  cache held. One picture for every node that takes it so, the one the
  first asked for.
- **Any other picture a cached node makes** (a resize, a turn, text as a
  picture, a New image, one a module drew or fetched apart) is kept as it
  is: `frameos.keepImage(picture)` (FrameOS 2026.12.3) turns a picture of
  this render into one the app keeps, with nothing copied. What a later
  node draws into it stays in it, which is what the graph's cache gave a
  node that drew into a cached picture.
- **A cache that keys on its inputs** keys a picture among them by its size
  (`G.keyOf`), as the graph's did: another picture of the same size is no
  new input, so a cached resize of a photo stands while the photo behind it
  is fetched again.
- A kept picture is the node's while its cache is good, and let go when it
  is not (`releaseImage`) before the next is made. The runtime lets an
  app's older kept pictures go when a new one needs the room:
  `frameos.hasImage(ref)` (FrameOS 2026.12.3) says whether one is still
  there, and one that is gone is made again. An app keeps eight pictures of
  any size, and more while together they are no more than eight panels'
  pixels (up to 48; off a board: there memory decides), so a split of
  twelve cached photos keeps all twelve, as the graph's cache did.
- **With no room to keep it** the fetch says so, and the photo is made at
  every render as without a cache, decoded straight into its room. The
  graph's cache did the same when memory did not allow: on a board a
  picture over 1 MiB stays only while as much is free with it held
  (`keepImage` answers false, and says so in the log once a refusal).
  (A refused keep is no error line in the frame's log: the app asked, and
  is told.)
- **Not kept**: a photo with a color profile of its own (the runtime sets
  no render's palette for a kept picture); a fetch of a module's with a
  `fit`, a `box` or `colors` of its own, which goes straight into the
  canvas; the canvas of the render itself. Those are made again at every
  render ("What differs"). The graph's cache also spilled a picture memory
  did not hold to the SD card and read it back: that is gone.

### A QR code, a camera

Two nodes that make a picture and are natives, each the built-in app's
own code behind a call (`G.qr`, `G.snapshot`). A third, a web page, is
refused ("What is not written").

**QR Code** is `frameos.qrImage(text, options)`: the app's picture
(`utils/image.nim` `qrPicture`, which the app calls too), its rounded
modules and alignment marks included, so the call draws what the node drew.
The helper works out the size as the node did: a share of the smaller side
of its room in the panel's pixels, or pixels a module or in all, those two
multiplied by the render scale. **The frame's own address is the runtime's
to write**: a node set to "Frame Control URL" or "Frame Image URL" is
`link: "control"` or `"image"`, and the runtime encodes the address
(`utils/url.nim` `frameLink`, the app's) with the frame's access key in it.
The scene's JavaScript names which and gets a picture; the address and the
key are never a string it holds, where the node's app read them in Nim. A
text too long for a code is `null` and one line in the log, and the helper
draws the node's error in words.

**RTSP Snapshot** is `frameos.videoFrame(url, { whole: true, timeout })`.
`whole` is new with this: the frame at the stream's own size (ffmpeg writes
one BMP, decoded within the bounds any picture is), where `videoFrame` cut
a frame to a box. The image node places it as it placed the node's
picture: any placement, the same pixels. The node ran ffmpeg as a shell
command and asked for `"shell"`; a still asks for nothing and goes through
the video guard (`spawn_guard.nim`: the address checked and pinned), so
the converted scene carries no `shell` tag: a video is no shell command,
and a cloud-managed Pi plays it (docs/video.md). The helper writes the
call as `frameos.videoFrame(`: the planes read a scene's text for it
(`sceneNeeds.ts` `VIDEO_CALL`, the backend's `_scenes_use_ffmpeg`, which
installs ffmpeg at a deploy as it did for the node).

Under the node's cache a code and a still are kept by the runtime for the
cache's seconds (`keep: true`, on `qrImage` and with `whole`), as a photo
is ("A cached photo"): the camera is asked once, and a code is drawn once
(on a board
a large one with rounded modules is 0.4 s of drawing: "On a board").

`frameos.qrImage` is 1.6 KB of an ESP32's image (3,471,504 bytes: the call
+1,047, its line of the prelude and its words +392, `qrPicture` and
`frameLink`, shared with the node's app, +342, the app smaller by 231).
`whole` and a still's `keep` are a Pi's alone: an ESP32 plays no video,
and its image has none of them. The QR Code app's own
0.4 KB and its loader left the image with the graph's runtime.

## What is not written

Every built-in node is written but one. **A web page
(`data/chromiumScreenshot`) is refused, by node**: it needs a browser on the
frame, no app has one, and nothing replaces it (docs/retired-apps.md "An app
that goes without a replacement"). Its Nim app left with the graph's runtime,
so **a scene that has it does not run on this runtime**: it does not start
and says which node ("A graph that starts"), as the 2026.12.4 release notice
tells owners (docs/release-notices/2026.12.4.md). Of the 83 graphs of
`e2e/scenes` and the 41 sample graphs there were at main 762d3d34e, all but
the Chromium Screenshot sample's are written: 123 of 124. That sample is gone
(#1341); the samples that are graphs (docs/scene-apps.md "The samples") are
all written.

`graphToApp` refuses, naming the node: Render SVG with an offset or a blend
mode; Download Image with a state key for its metadata; a scene node used
for its value; an app of the category `render` run from a flow; data that
feeds itself and a flow that returns to a node it ran (the program guarded
both at run time); a JS app whose own files declare a `frameos` (the
converter gives each module the graph's by that name); an app that lists
`"*"` in a scene where another node hears an event by a name that app does
not list, an event node with nothing after it included (what `"*"` hears is
the events contract's, which the converter does not read: handed such an
event, nothing in the app could tell whether `"*"` had brought it).

**A refused graph does not run.** Its scene does not start, and the error
its frame shows says which node has no way to be written ("A graph that
starts"). None of these is in a graph of the tree or of the former samples,
but the web page.

## A graph that starts

A scene of nodes that reaches the runtime as it is (an older backend's
push, an upload, a frame's own save, the editor's preview of a diagram) is
written when it is started: `initScene` asks `graphAsApp`
(`interpreter.nim`), which runs the converter the runtime carries
(`graph_to_app.nim`, "Written on a frame") on the scene's text and starts
the app it answers, the app's files in memory.

- One conversion a scene: what was written is kept by the scene's parsed
  form (`writtenGraphs`), so a scene started again (a switch back, a second
  window, a `<Scene>` of it) is not converted again, and a set that is
  replaced lets its entries go.
- A graph with no app is an error at its start, in the converter's words:
  `Scene <id> is a node graph that cannot be run as an app: <why>`, drawn
  on the panel as any scene's failure to start is. Asked again, it says the
  same without converting again. Why: a node the converter refuses; on a
  board, no room to convert now (`converterRoomProblem`: 0.875 MB and 5.25
  times the app's text, asked after what a render can rebuild was let go);
  a graph whose text the runtime no longer has.
- The scene that runs is one app and nothing else (the log's `nodes: 3`
  are the three names a one-app scene stands for). Its panels, where
  the graph had scene nodes, are that app's `<Scene>`s ("What differs").
- The wasm runtime carries the converter too: a diagram previewed in the
  editor, rendered for a thin client or a virtual frame, or checked by the
  AI runs as its app there, written by the same file the planes call. A
  scene that came in a list keeps its own text for it (`keepGraphText`):
  what that host reads again by a scene's id is the payload, every scene of
  it, where a board's is the one scene in its slot.

Where a host already wrote the app (a Linux frame's copy, a board's slot),
the runtime is handed the app and none of this runs.
`frameos/src/frameos/tests/test_graph_start.nim` holds it: a graph written
and run, one that cannot be written saying why each time with one
conversion, and code that does not compile as the app's own error at its
render.

## What differs

What a graph did on the runtime that ran it (FrameOS before 2026.12.4: "the
graph", "the program" below) and what its app does. The two were measured
side by side until the graph's runtime left; the numbers are from then.

- **A scene node is a `<Scene>`.** The graph's scene node made its scene
  when the graph started and ran it inside the split's cell. The app draws
  a `<Scene id>` there ([scene-layouts.md](scene-layouts.md)), so: the
  panel's scene is made at the first render, not before it; a scene node
  that fills several cells is a scene in each, with its own state, where
  the graph ran one scene in all of them; a panel whose scene the frame
  does not have is left empty with a `scene:embed:unknown` log line, where
  the graph refused to start; and the pictures kept of panels that are not
  due share one budget with the app's other `<Scene>` pictures. **What
  paces what is as it was** ([scene-rhythm.md](scene-rhythm.md)): the
  `<Scene>` is written `wakes={false}`, so a scene node in a scene built by
  hand still renders at most as often as the scene holding it, on every
  display, and a generated split follows its panels as before (a child
  scene's field named `wakes` cannot be set from the node, as one named
  `id` could not).
- **An event node does not keep a key from the UI.** On the graph's
  runtime a scene with a `button` or `keyDown` event node kept the frame's
  keys from the ring of things to press (docs/jsx-ui.md "Keys"); the app
  hears the event and the ring moves too. An app keeps a key by returning
  true from `onEvent`, which also asks for a render, and a render a press
  is not what the graph did.
- **An event node with nothing after it still listens.** Input reaches a
  scene only under the names it listens for (docs/events.md), so the app
  lists the event and does nothing with it, as the graph did.
- **A dispatch node that sets the scene's state** (`setSceneState`) sends
  what the event takes: its keys under `state`, each in its field's kind
  (an integer, a float, a boolean, text), and `render` beside it. A color
  is sent as it was written.
- **`init`** runs when the scene's interpreter starts: at its first render,
  and again after the interpreter was let go (a board short of memory, a
  deep sleeper at every wake). The graph ran its `init` flow once when the
  scene started.
- **A node's cache keeps its rules and its pictures** (its seconds, its
  expression's value, its inputs with a picture among them by its size;
  "A cached photo"). What went with the graph's own cache is what it did
  beyond that: a picture memory did not hold spilled to the SD card, a
  slideshow's kept decode, the per-node profile of `set debug 1`.
- **A picture that could not be made.** The graph paints the error as the
  picture and goes on; the app goes on without it, logs it, and the scene
  paints the error only when nothing else was drawn. What follows in the
  flow (a caption, the next sleep) runs either way. Download Image answers
  its error as a picture in both, and so does an image node with nothing
  wired into it: here the same words at the same size, set by the UI layer.
- **An input that could not be made.** The program logged it, left the
  field as it was and ran the node; the app logs it and leaves the node out
  (`G.step`). The flow goes on in both. A node's own work that throws in a
  render is the scene's painted error; the program logged it and showed
  what was drawn so far.
- **A downloaded text.** Download URL handed an app whose field takes a
  stream (`byteIter`: the iCal app) the body as a file it read a line at a
  time, however long, and so does the app: a node all of whose takers are
  such fields is `frameos.fetchStream`, its body in memory or on the card
  as the app's was, read again at each render while the node's cache holds
  (the stream is rewound). One that fails is a log line and an empty
  stream. Any other taker gets `frameos.httpRequest`'s string, held to the
  JS fetch limit; its error reads `HTTP 404: <body>`, without the reason
  phrase.
- **Something drawn over a scene** in one render throws: a `<Scene>` is an
  element of the UI the render returns, laid over the canvas, and what a
  later node draws in its room would end up under it. A UI a later node
  draws over is drawn into the canvas and loses its handlers; one that
  nothing is drawn over keeps them.
- **A UI beside other pictures is not fitted.** The image node applied the
  panel's automatic fit to the rectangle it drew, a UI's too; a UI that
  waits is drawn over the canvas after the app's painting, by the runtime,
  with no fit. On a palette panel its colors are the UI's own, where the
  graph's were stretched to the panel's range. Everything else is fitted
  as the graph fitted it, rectangle for rectangle: a picture placed, a
  photo decoded into its room (under `center` and `contain` on the part of
  the room it landed on, never the ground around it), SVG, an error's
  words, and a UI that something is drawn over.
- **A photo beside a scene, on a device.** The graph left a photo decoded
  straight into its cell unfitted when the scene also held a scene node:
  the scene's rectangle, in the canvas's pixels, was taken out of the
  cell's own. The app fits it like every other photo.
- **Local Image.** A path that is not whole ("./assets/photo.png") is read
  from the frame's assets folder, where the node read it from wherever the
  runtime was started. A folder outside the assets folder is read on a
  Raspberry Pi (the storage `"files"`); an ESP32's node read any path of
  the board, its app the assets folder alone. A file with nothing in it is
  passed over when its turn comes and still counted (`total`, `index`, the
  counter's round), where the node left it out of its list at one stat a
  file a render. The metadata's `width` and `height` are the room's for a
  picture that went into its room: what the graph said of a photo it
  decoded into its canvas (a JPEG anywhere), where it said the picture's
  own size of one it could not decode there (a PNG on a host). A picture
  that cannot be read is the node's error in words without the decoder's
  own line under them. The random order is another shuffle (the app's is
  dealt from a number it remembers, so a round goes on after the
  interpreter went), and names that differ only by the case of a letter
  outside ASCII may sort the other way round.
- **Log lines** are the app's (`frameos.log`, `frameos.error`): the
  program's own events (`interpreter:setField:error`,
  `runEvent:noListenerMatched`, a node id on a code node's console) are not
  made.
- **The node an error is marked on** in the editor
  (`frontend/src/utils/frameRuntimeErrors.ts`) is the one that failed, where
  the graph marked the one it was wired into. The app's lines number the
  app's own nodes, so for a frame that runs diagrams as apps the numbers are
  not read: the node is the innermost function of the diagram in the error's
  stack (`value_3`, `flow_7`, `code_3`: its place in the scene, from 1), or
  the app whose folder it is in. So a function the converter writes for a
  node keeps that name, and what a helper catches it hands to
  `frameos.error` whole (`tell`), which logs the stack beside the words. A
  2026.12.3 frame logs the words alone and nothing is marked. Code that does
  not compile marks nothing either: the app has no function to name, and the
  whole scene says why it did not start.
- **A node's cache** goes when the scene's interpreter goes (a frame that
  sleeps deeply starts each render without it, as it started without the
  program's; a frame that stays awake loses it when memory runs so short
  that its interpreter is let go, where the graph's cache, held outside the
  interpreter, stayed). A picture a cached node makes is kept for the
  cache's life as the graph kept it ("A cached photo"): a photo under any
  placement, a QR code, a camera's still, and any picture a
  built-in app or a module made. What is not kept is listed there: a photo
  with a color profile of its own and a module's fetch straight into the
  canvas are made again at every render.
- **A camera that gives no picture** is said in `videoFrame`'s words, which
  are why (ffmpeg's own last line, "the video did not answer in time", the
  guard's refusal), under "No picture from the camera."; the node said how
  ffmpeg ended ("ffmpeg failed to run (exit code 1)"). A node with no
  address at all says "no URL configured", the node's words, and logs
  nothing, as the node did not.
- **A view over a picture, to a level or two.** The view's rectangle
  reaches the draw as four numbers of single precision from an app
  (`frameos.placeImage`'s `part`) and of double from the graph's node:
  where a row or a column's weight fell on a step it is one 256th off, a
  level or two in a channel of some pixels. Most views are the same pixels.
- **One cached photo covering rooms of two sizes, or covering one room and
  placed another way in the next** (and a cached still or page the same).
  The graph's cache held the picture its first node took (on a device, and
  for a local picture anywhere, the one decoded into that node's room) and
  placed that same picture in every other room: enlarged and cropped again
  in a larger one, a covering crop where another node contained it. The app
  makes a covered room's own for each size, and one more for every other
  placement together: the right picture in each, and one fetch each where
  the graph made one (from an address that answers another photo each
  time, another photo in each). Rooms that all place it another way than
  `cover` share the one picture, as the graph's did (contained in the first
  room, on a device that is a picture of that room's size, and the next
  room contains that: the graph's own).
- **A color or gradient asked for its picture.** A graph's color or
  gradient wired into an image node painted the image node's room itself;
  the app paints a clear picture of the room's size and places it: the
  same pixels, one more picture in memory while it is placed, and the
  placing's time (below). No sample wires one so; a color or gradient in
  the flow is drawn straight into its room in both.
- **`init`** runs when the interpreter starts, which on a frame short of
  memory can be more than once a scene.
- **A photo an app draws inside a UI of its own**, under an image node set
  to cover, contain or center: a device decodes it into the canvas under
  that placement, in the graph and in the app. A host handed the graph's
  app the photo at its own size; it gets it placed now, as a device does.
  (Under `stretch`, the default, nothing differs anywhere.)
- **What was drawn before a photo**, inside the photo's room, is gone under
  `contain` and `center`, where the graph's photo left it showing around
  the picture.
- **The size of the text, and a QuickJS of its own.** The generated code
  (`app.ts` and `graph.ts`, without the graph's own apps) is parsed at every
  scene start, where the program's kit was bytecode in the image. Over the
  graphs of `e2e/scenes`: 3.3 KB at the median (0.9 to 5.4) for the 43 that
  return one picture, 7.7 KB at the median (2.4 to 16.7) for the 38 that
  paint (15 KB, 6.8 to 25, while text and the painter were JavaScript of
  the app's own). A graph with a Local Image carries its helper, 4 KB of
  that. And a graph of built-in apps alone ran no JavaScript: as
  an app it is a scene with code, with an interpreter of its own.

  **On a board** (a reTerminal E1002: ESP32-S3, 8 MB of PSRAM, Spectra 6,
  800x480; an image of this branch with the graph's runtime in; each scene
  put over the console in both forms, switched to from a scene with no
  JavaScript, four times each in turn; the render line's scene time in ms,
  medians, without the 475 ms of dither and pack every render has in both;
  in brackets the app while text, the split and the painter were JavaScript
  of its own, measured the same way the day before):

  | Scene | Graph, start | App, start | Graph, again | App, again | PSRAM the app takes |
  |---|---|---|---|---|---|
  | black (a background, nothing drawn) | 40 | 78 (118) | 24 | 28 (67) | 105 KB |
  | jsxDvd (one JSX app: the control) | 202 | 203 (202) | 146 | 144 (143) | 4 KB |
  | renderTextRich (one text) | 102 | 158 (385) | 76 | 88 (161) | 110 KB (208) |
  | renderTextPosition (a split, nine texts) | 692 | 650 (1,150) | 576 | 520 (733) | 92 KB (243) |
  | dataClock | 480 | 434 (738) | 124 | 108 (304) | none (62 KB) |
  | logicSetAsState | 298 | 285 (505) | 164 | 144 (262) | 35 KB (97) |
  | weatherStacked (a split of SVG apps) | 2,264 | 2,278 (2,394) | 1,641 | 1,529 (1,630) | none |

  A converted scene costs what its graph did, and a little less where the
  graph ran a program beside its apps. What is left is the interpreter a
  graph of built-in apps alone never had: 40 to 60 ms at the start and about
  100 KB of PSRAM, and some 10 ms a render. The phases of renderTextRich's
  start (158 ms; they nest and do not add up): the app prelude 17, the
  compile 20, `init` 53, `get()` 87; of its next render (88): `get()` 80.
  The graph's 102 and 76 are nearly all the Text app (81 and 72), which is
  what `frameos.text` is. Six of the seven pairs put the same packed picture
  on the panel (the firmware skips the write of a picture that did not
  change, and did, from graph to app and back; four differed before); the
  seventh is a clock whose seconds moved. Nothing crashed, ran out of
  memory or lost an interpreter. A frame on battery that sleeps deeply
  starts its scene at every render, so there the start is the render.

  What would take the start back: the helpers as a kit in the image
  (bytecode, read once a context, as the program's kit was), for the compile
  and `init`.

  **Pictures handed from node to node**, the same board (2026-12-09, three
  times each in turn, this branch's image):

  | Scene | Graph, start | App, start | Graph, again | App, again |
  |---|---|---|---|---|
  | renderSplitData (a split drawn into a picture, placed over a gradient) | 844 | 872 | 754 | 721 |
  | renderTextSplit (text as pictures, placed in a split) | 932 | 997 | 495 | 515 |
  | dataNewImage (three cached New images placed in a split) | 707 | 794 | 564 | 631 |
  | dataNewImageNext (a cached New image a split draws into, over the canvas) | 553 | 634 | 339 | 540 |
  | renderGradientSplit (two of three gradients asked for as pictures) | 389 | 467 | 318 | 384 |
  | renderColorImage (a color asked for as a picture the size of the canvas) | 107 | 486 | 83 | 415 |

  All six pairs put the same packed picture on the panel. The start is the
  interpreter's again (40 to 90 ms). The renders after it differed by the
  two bullets above: a cached New image was made again then (dataNewImage:
  three small ones, 70 ms; dataNewImageNext: one the size of the canvas with
  a split drawn into it, 200 ms). It is kept now (`frameos.keepImage`, "A
  cached photo"), and the two draw again in 575 and 343 ms where the graph
  took 564 and 339 (2026-12-10, the image of 43e106708, each graph converted
  on the board, three times, medians; they start in 784 and 626). And a
  color or gradient asked for its picture is a
  picture placed (placing one the size of the canvas is 260 ms on this
  board, in a graph too: it is most of dataNewImageNext's 339). A photo an
  app fetches, placed under cover, contain, center and stretch, in a cell
  and with text over it, costs what it did (cover 1,023 and 1,028 ms at the
  start, contain 700 and 700, in a cell 446 and 440) and is the same packed
  picture.

  The first measurement of these scenes is why the test below runs
  everything again as a board. A picture as large as the canvas was held to
  what a decode may take, a third of the render's memory, came out smaller
  and was drawn stretched: the New image app's own graph took 1,456 ms a
  render here (339 now) and renderSplitData as an app 1,938 (721). A
  picture nothing is decoded into is held to the memory there is
  (`utils/image.nim` `boundedRequestedDimensions(plain = true)`: New image,
  Resize, `frameos.picture`). And four pictures were fitted over another
  rectangle than the graph's image node fitted, which no host test saw
  with the fit off.

  **A folder's pictures**, the same board (2026-12-09, three times each in
  turn, this branch's image): three JPEGs in a folder of its card (a.jpg
  800x480, B.jpg 1200x800, c.jpg 640x480), a render's time in ms by the
  photo it loaded, medians:

  | Scene | Photo | Graph | App |
  |---|---|---|---|
  | localCover (the folder by name, covering the canvas, no cache) | a.jpg | 1,675 | 1,713 |
  | | B.jpg | 2,349 | 2,342 |
  | | c.jpg | 1,625 | 1,640 |
  | localRandom (the same, dealt at random) | a.jpg | 1,642 | 1,697 |
  | | B.jpg | 2,340 | 2,416 |
  | | c.jpg | 1,639 | 1,642 |
  | localCenter (B.jpg alone over a color, its middle shown) | B.jpg | 2,195 | 2,298 |
  | localSearch (the whole card searched, 466 files on it) | a.jpg, the start | 2,083 | 1,940 |
  | | B.jpg | 2,531 | 2,554 |
  | localKept (over a color, contained, the node's cache of 900 s) | a.jpg, the start | 1,931 | 1,816 |
  | | a.jpg again | 405 | 1,662 |

  All five pairs put the same packed picture on the panel, and the node's
  counter walks the folder in the same order in both. A render is the
  photo's decode, the same call in both forms; the card searched starts
  sooner as an app, which asks the size of the one file it picks where the
  node asked every file's. Nothing crashed, ran out of memory or lost an
  interpreter; the app's interpreter holds 140 KB of PSRAM the graph's
  program did not. The one difference is the last row, the cache bullet
  above with a photo in it: the graph's cache held the photo (a picture of
  its own of the canvas's size, 1.5 MB here, while memory allowed) and the
  next render drew it in 405 ms, where the app decoded the same photo again
  (1,662). It is kept now as the graph kept it: on 2026-12-10 (the image of
  43e106708, the graph converted on the board, three times, medians)
  localKept started in 2,019 ms and drew again in 406. The next table has
  the rest.

  **A cached photo, a view and a resize**, the same board (2026-12-09,
  three times each in turn, this branch's image), B.jpg (1200x800) from
  the card: the render a scene starts with and the one after it, in ms,
  medians, and the PSRAM free after the two:

  | Scene | Render | Graph | App | PSRAM free, graph | app |
  |---|---|---|---|---|---|
  | keptAlone (the photo alone, covering, the node's cache of 900 s) | the start | 2,493 | 2,452 | | |
  | | again | 374 | 138 | 4,046 K | 4,672 K |
  | keptCover (the same over a color) | the start | 2,480 | 2,500 | | |
  | | again | 394 | 156 | 4,046 K | 4,682 K |
  | keptContain (over a color, contained) | the start | 2,401 | 2,353 | | |
  | | again | 370 | 2,217 | 4,037 K | 5,447 K |
  | zoomKept (a view, the app's defaults, over the cached photo) | the start | 2,084 | 2,201 | | |
  | | again | 139 | 144 | 4,224 K | 4,118 K |
  | zoomPlain (the same, no cache) | the start | 2,062 | 2,240 | | |
  | | again | 2,042 | 2,075 | 5,575 K | 5,424 K |
  | resized (the photo behind a resize to 400x240, no cache) | the start | 1,687 | 1,831 | | |
  | | again | 1,655 | 1,709 | 5,140 K | 5,436 K |

  A photo that covers its room is kept now, and drawn again sooner than
  the graph drew its own: the app's is one picture in the canvas's format
  copied onto the canvas (0.77 MB here), the graph's a picture of four
  bytes a pixel (1.5 MB) placed by the image node. A view over a kept
  photo is the graph's time, and holds the picture the graph held. Without
  a cache a view and a resize decode the photo at the size the graph asked
  (the same decode: the times follow each other), and a scene starts 0.1 to
  0.2 s later as an app: its interpreter and the helpers' compile. Nothing
  crashed, ran out of memory or lost an interpreter.

  A contained photo was decoded again at every render when this was
  measured (2,217 ms where the graph's cache answered in 370). It is kept
  now the way the graph kept it, a clear picture of the room's size the
  photo is decoded into (`into`), and so is a stretched one; a centered one
  is kept whole and placed. The same board on 2026-12-10, the image of
  43e106708 (no graph runtime in it: each graph converted on the board when
  it starts), three times each, medians, the graph's numbers from the
  table above:

  | Scene | App, start | App, again | Graph, again | PSRAM free |
  |---|---|---|---|---|
  | keptContain | 2,530 | 372 | 370 | 3,975 K |
  | keptStretch (stretched over the canvas) | 2,657 | 393 | | 3,965 K |
  | keptCenter (centered at its own size) | 2,434 | 344 | | 4,190 K |
  | keptCover | 2,486 | 153 | 394 | 4,675 K |
  | keptAlone | 2,457 | 131 | 374 | 4,678 K |
  | zoomKept | 2,229 | 135 | 139 | 4,118 K |

  A contained or stretched photo now holds what the graph held (a picture
  of four bytes a pixel, the canvas's size) and draws again in the graph's
  time; it starts about 0.13 s later than the graph's (the interpreter, as
  above) and 0.18 s later than the app that decoded it straight into the
  canvas, which is the copy the graph made too. Nothing crashed, ran out
  of memory or lost an interpreter, and every third render was the same
  picture (the panel skipped it).

  **A QR code**, the same board (2026-12-09, three times each in turn,
  this branch's image), over a color, in the middle; the render line's
  scene time in ms, medians:

  | Scene | Graph, start | App, start | Graph, again | App, again |
  |---|---|---|---|---|
  | qrLink (the node as it comes: the frame's control page, two pixels a module, its cache) | 87 | 168 | 56 | 67 |
  | qrLinkPlain (the same, no cache) | 91 | 157 | 75 | 86 |
  | qrText (a text, 80 % of the panel's smaller side, rounded and spaced modules, its cache) | 527 | 586 | 143 | 153 |

  All three pairs put the same packed picture on the panel. The start is
  the interpreter's again (60 to 80 ms), and a render after it the graph's
  and some 10 ms. A code under its node's cache is kept: before `keep` on
  `qrImage` the large one was drawn again at every render, 523 ms where
  the graph's cache answered in 143. Nothing crashed, ran out of memory or
  lost an interpreter.

## Tests

- `docs/graph-to-app-fixtures.json`: 137 graphs, one or more for every row of
  the table above (every placement and every blend mode of Render Image a
  cell each), each with the events it is sent (and the scenes its scene
  nodes name), and 7 graphs that are refused with the kinds their problems
  name. Written by `frameos/tools/generate_graph_to_app_fixtures.py`, where
  a case's apps read as code. A case's `files` (Local Image's folders: PNGs,
  a JPEG with EXIF, a color profile, a file with nothing in it, one that is
  no picture; a 512x384 JPEG that a decoder makes smaller by the size it is
  asked for, so a wrong size shows) are written to disk by the test, under
  the frame's assets folder or beside it, and a `write` among its steps
  writes one again; `repaint` among its steps is a render of a scene
  that is not due; `round` holds pictures dealt at random to showing each
  once a round. A download from an address with `another` in
  it answers another photo each time, so a photo that is kept shows as the
  one it was. A view is held still by a phase its scene's state keeps and
  a cycle too long for any clock to move (the app read the frame's clock,
  which no test pins for it). A case's `permissions` are what its app's
  config.json asks for (nothing for a camera's still) and its `needs` what
  the planes read off its text (`video`), both held by the SPA's runner
  too.
- `frameos/src/frameos/tests/test_graph_to_app.nim` runs the converter in
  QuickJS and the app it writes of each graph, through every step (a tap
  on a UI among them), with no error. **There is no program to hold the app
  to any more.** Until the graph's runtime left, this suite ran each graph
  both ways and held the two to the same pixels, the same state after every
  step and the same sleep asked for; what the apps held on that day is
  `docs/graph-to-app-held.json`, and the suite replays it: the state after
  every step and the sleep of every render, exactly, and every render's
  picture as the mean color of its 8x6 tiles, within 4 levels (a guard
  against a picture that went wrong: a line of text gone, a photo placed
  elsewhere, another blend; not a measure of the same pixels. Pictures dealt
  at random have none, and an error in words that names the test's own
  folder is left out). `FRAMEOS_GRAPH_TO_APP_RECORD=1` writes the record
  again: only after a change to a case, and after reading what changed in
  it, since the record is then the app's word about itself.
  Photos are answered
  at the download seam as a host decodes and as a device does (into the
  canvas, under the fit asked for), and every other request by the test's
  own web (`httpRequestSeam`, a seam of the HTTP client that exists in a
  test build alone): a text, a feed of lines, a picture, a 404.
  The test's frame has an address and an access key, so a QR code of the
  frame's own link is a code of something. No ffmpeg runs:
  `frameos.videoFrame`'s ffmpeg is a script (`FRAMEOS_FFMPEG`)
  answering one BMP (another each time from a camera named so, none from
  one that is gone, one of its own to a caller that waits seven seconds, so
  the seconds asked for show).
  Every graph then runs **again as a board** (`asBoard`): the panel's
  automatic fit on with a color e-paper's palette, render memory for two
  pictures of the canvas where a decode may take a third of it, and photos
  decoded into the target they are offered. A host with the fit off and
  memory to spare shows none of what a board does with a picture's size or
  its colors. The record has a board's (and a device's) own entry wherever
  it is not the host's. Two fixtures say why a device's picture is not a
  host's (`device`: one cached photo placed two
  ways, and in rooms of two sizes); those two are held there to the app's
  own picture as a host (every 32-pixel tile within
  20 levels: the same photo in each room, decoded at another size). A
  fixture's `memory` is the render
  memory of its board: too little to keep a photo, which is then fetched at
  every render.
  An error a built-in app drew in words (a download that failed), which the
  app writes as a UI, is held to being no picture its scene shows in another
  render (`unlike`).
  Then every graph of `e2e/scenes`, with no network: **all 83 are written**
  and run as a host and as a board, and the three that log an error are the
  three whose graphs did (`Failing`: a download of nothing, an image node
  with nothing wired). Seven of them
  load a local image (the scenes of blend modes, masks, resize, rotate and
  opacity), the pictures of `e2e/assets` named whole
  (`withWholePaths`). **Their pixels are the scene renderer's snapshots**
  (`e2e/snapshots`), which are of the apps: the harness starts the real
  runtime on these graphs. On the last day of the graph's runtime 80 of the
  83 drew their program's picture to the pixel, two were errors drawn in
  words (2 levels apart by their tiles at most) and one the view of
  `renderZoomPan`, within 2 levels a channel.
  `FRAMEOS_GRAPH_TO_APP_SCENES=<dir>` adds a folder as a report, on the
  network as it is (40 of the 41 former sample graphs are written, the web
  page's refused; measured both ways the day all 41 still ran: 18 the same pixels, 10 that fetch a random photo, 12
  that failed as their graph failed, and the webcam sample's "no URL
  configured").
- `frameos/src/frameos/tests/test_graph_start.nim` holds what a runtime does
  with a graph nothing wrote for it ("A graph that starts"): it runs as its
  app, written once; one the converter refuses does not start and says
  which node; a scene with neither nodes nor an app draws its background.
- `frameos/src/frameos/js_runtime/tests/test_canvas_natives.nim` holds the
  calls themselves, to the built-in app where the runtime still has its
  module and to the helper the call shares with it otherwise: `frameos.text` to the Text app's
  pixels (its defaults, every option, a box, a render scale, a round panel,
  a canvas of the app's own), `frameos.splitBox` to the Split app's cells, SVG
  in a box, a UI returned over a painted canvas and its tap, the fit of a
  picture placed beside a fill, a stream fetched and read again;
  `frameos.picture` and `frameos.placeImage` with a `fit` to the New
  image and Render Image apps (placements, offsets, blend modes, into a
  picture and into a box), `frameos.text(options)` to the Text app's
  value, a picture turned and made clearer and a fade in place to the
  Rotate image and Opacity apps, and the twenty blend modes' names one by
  one; `frameos.qrImage` to the QR Code app's picture (by the module and by
  the side, its padding, colors and radii, its defaults, the frame's two
  links: the app's answer holds a picture's id and size, and neither it nor
  the log the address or the key; a text too long is `null` and one log
  line; a code kept is there at the next render, one not kept is not).
- `js_runtime/tests/test_video_js.nim` holds `videoFrame`'s `whole` with a
  real ffmpeg (the clip's own 160x90 whatever size is said, kept across
  renders) and `video/tests/test_video_args.nim` its command line.
- `frameos/src/frameos/tests/test_local_photo_scenes.nim` holds what Local
  Image's helper asks of the asset calls: a file's size in the assets
  folder and anywhere an app with `"files"` lists, and nowhere else (no
  grant, no storage said, a path that climbs, a frame that holds apps to
  their scene's folder); a photo's EXIF beside its picture; the nine
  placements at the picture's own size; `context.repainting`.
- `cloud/apps/auth-web/src/test/shared-spa/graph-to-app-fixtures.test.ts`
  runs it as the SPA does: what it makes is a one-app scene by
  `sceneAppKey`, passes `sceneAppConfigProblem`, keeps every file of every
  app and leaves the graph it was handed alone.

## Sent to a frame

A plane keeps a scene as its owner wrote it: a graph stays a graph in the
backend's rows and in the store's zips, and the editor draws it. What is
converted is **the copy a runtime is sent**, as a retired app's keyword is
decided per runtime ([retired-apps.md](retired-apps.md)):

- a runtime from `GRAPH_TO_APP_FIRST_RUNTIME` on (2026.12.3, the first that
  reads every call a converted scene makes), and one that never said its
  version, receives each graph as the app `graphToApp` writes from it;
- an older runtime receives the graph, which it runs;
- a graph the converter refuses goes as the graph to both. A runtime from
  2026.12.4 on does not start it, and says which node has no way to be
  written ("A graph that starts").

Where:

- **The cloud**: `scenesForFrame` (`cloud/apps/auth-web/src/lib/retired-apps.ts`),
  which every push to a frame goes through, ends in `graphsForRuntime`:
  after the apps a runtime has are settled (`scenesForRuntime`, whose corpus
  is unchanged), since those are the apps the converter then reads. Its own
  renderer (`scene-render.ts`: thin clients, virtual frames, boards rendered
  on the server, the AI's render check) runs the scenes the same way, by
  the version of the runtime it carries. **The service keys a scene asks
  for are read before the conversion** (`buildScenesPayloadForFrame`, off
  `scenesForRuntime`'s scenes): every app node of the graph, whether a flow
  reaches it or not, which is the list the owner was shown and granted
  against. The written app's own `config.json` names the keys of the nodes
  that run, and those are the ones the runtime lets its code read. A
  backend reads the same list off the scene it stores.
- **A backend**: `scenes_for_frame` (`backend/app/utils/retired_apps.py`),
  the same order, through `backend/app/utils/graph_to_app.py`. The backend
  is Python and the converter is not ported: it runs the one file by the
  node it renders with (`backend/tools/graph_to_app.mjs`; node reads the
  `.ts` as it is, its types stripped), all the graphs of a list in one
  process. A conversion is about 65 ms, so what the converter answered is
  kept by the scene's bytes and the converter's: a scene is converted once
  however many frames pull it. The Docker image copies that one file beside
  `frontend/dist`. **Where node or the file is missing, or node cannot
  answer, a graph goes as the graph** and the log says so once (a node that
  failed is not asked again for five minutes: the callers are requests).
  The frame then writes it itself, with the same file ("Written on a
  frame"): such a backend goes on working, and so does one from before
  2026.12.4, which converts nothing. What it costs is the frame's time and
  memory where it was the plane's.
- **The store, for a frame with no plane**: such a frame installs a scene
  from `GET /api/store/scenes/<id>/scenes.json` itself. From 2026.12.4 it
  says which runtime it is (`?runtime=<version>`: `scene_store_linux.nim`,
  the ESP32's `fos_store.c`) and gets what a plane would send it, a scene
  that is one app as it is written and a graph as its app. A caller that
  does not say is any runtime there ever was, and gets graphs as before.
- **The browser flasher** writes the repo's samples as they are and converts
  nothing: some are apps already, and a board writes the app of one that is a
  diagram itself ("Written on a frame").

**A written app says what it was written from.** Its `config.json` ends in
`"written": {"from", "as"}`: `from` is a sum of the scene the converter was
given, `as` a sum of the files it wrote. `writtenFrom(scene)` reads it back
(`{from, untouched}`: whether the files are still the ones written) and
`graphSum(scene)` is the `from` of a graph one holds. They are sums of
characters, sixteen hex digits, there to tell texts apart by accident:
nothing is decided by them that a frame could not decide for itself. For the
sum to hold, the apps' test files are taken out before a graph is written,
on both planes, and nothing changes the written files after.

**A frame's sync reads the sent form as the stored scene.** A Linux frame
answers its scenes as it holds them, so a graph comes back as the app it was
sent. `frame_sync.py` `_scenes_as_stored` puts the backend's scene in its
place, so the form is no change to sync and no merge stores a written app
over the graph. The backend's scene is the stored one or the one last
deployed (a graph edited on the backend since is the backend's change
alone), and the frame's copy is it when either holds:

- it is exactly what this backend sends that runtime now (which also covers
  a one-app scene held as its graph by an older runtime);
- it is a written app whose files nobody touched, that says it was written
  from that graph, and whose name, settings and fields are the scene's:
  whichever version of the converter wrote it. The backend asks node for
  that (`written_stamps`), once a sync.

A scene changed on the frame (its code, its name, a field) is a change as
before, and taking the frame's side then stores an app: on a frame, a
converted scene is one app, in its settings, its Code editor and its own
admin page.

What it costs a frame, beside "What differs" above:

- **Its size.** A converted scene carries the helpers it uses. The 131
  graphs of the corpus are 201 KB as graphs and 1,405 KB as apps: a median
  of 1.3 KB becomes 10.2 KB (1.7 to 20.7 KB). The QR code measured on the
  board above is 953 bytes as a graph and 9,928 as its app. An ESP32 keeps
  one file a scene on `/state` (512 KB on the 4 MB layout, 1 MB on 8 MB,
  8 MB on 16 MB): sixty small graphs that took 80 KB take 600. Nothing new
  checks that a set still fits once it is converted: a board refuses what
  it has no room for, as it does any set. What takes this back is the
  helpers as a kit in the image, once, as the program's kit was ("On a
  board").
- **The start**: the interpreter a graph of built-in apps alone never had,
  40 to 90 ms and about 100 KB of PSRAM ("On a board", measured against the
  graph's runtime while there was one). A frame on battery starts its scene
  at every wake.
- **One push.** The first set sent after a plane starts converting differs
  from the one the frame holds in every graph, and is sent whole.

What holds it: the cloud's `retired-apps.test.ts` ("graphs sent as apps":
which runtimes, every graph of the corpus, the keys declared) and the
store route's two cases in `store.integration.test.ts`; the backend's
`test_graph_to_app.py` (the same corpus through node, the first runtime
equal to the converter's, one conversion a scene, no node, a node that
cannot answer, what a written app says of itself) and
`test_frame_sync_scene_compare.py` (the form sent, a graph edited since the
deploy, another converter's app, an app changed on the frame).

## Written on a frame

A plane writes a graph's app before it sends it. A frame also holds graphs
no plane wrote for it: deployed before its plane converted, pushed by a
plane that does not convert, installed from the store by an older runtime,
saved on its own admin page. It writes those itself, with the same file,
and since no runtime runs a graph that is how they run at all: an update
to 2026.12.4 finds a frame's graphs and writes them, with no step for its
owner and no required stop ([upgrade-stops.md](upgrade-stops.md)).

**The converter in the runtime.** `prepare_assets.py` puts
`sceneGraphToApp.ts` into the runtime deflated and without its comment
lines (27 KB of its 104, `src/assets/graph_to_app.nim`; `--code` in
`generate_compressed_asset_nim.py` drops the lines that are only a comment
outside the file's template literals, which are the helpers' text and stay
byte for byte), and `frameos/graph_to_app.nim` runs it as a JS app in a
QuickJS of its own, which goes when the caller is done: `asApp(sceneJson)`
is the scene `graphToApp` writes, or "" where it writes none. On the
machine the tests run on, the converter starts in 4 ms (inflate, compile)
and a scene after that is 1 ms (the corpus's) to 14 ms (83 KB, the biggest
of a bench frame's own), its interpreter holding 450 KB. Every runtime
carries it: a Linux frame, an ESP32's firmware, and the wasm runtime of the
preview and the planes' renders (27 KB of each, deflated), where it writes
a graph that starts ("A graph that starts").

**What a frame writes is what a plane writes.** The corpus has `sums`: the
`written` of each of its 137 graphs' apps, folded in order into one number
for the graphs given and one for the files written. The corpus's generator
writes them from node; the planes' runner folds its own in node
(`graph-to-app-fixtures.test.ts`) and `test_stored_graphs.nim` folds what
the frame's QuickJS writes of each scene's text as Nim writes it. Both get
the corpus's, so it is one app wherever it is written, and the runtime's
tests, which convert in QuickJS, run the app a plane sends. The sums go
stale with any change to the converter: run
`python3 frameos/tools/generate_graph_to_app_fixtures.py` (one line
changes).

**A Linux frame keeps the graph and runs the app.** Its own admin page is
the scene editor, and `scenes.json` is what that editor, the frame's API,
the Code editor and a backend's sync read. So that file is never changed: a
diagram stays a diagram for whoever edits it there, and a backend reads
back exactly what it sent. What runs is a copy beside it:

- `state/scenes_as_apps.json` is the same list with each graph the
  converter writes replaced by its app (a graph it refuses stays the graph
  there, and does not start: its scene says why);
  `state/scenes_as_apps.meta.json` says which scenes it
  was made from (a digest of their text), by which converter (a digest of
  the file in the runtime) and each graph's own digest;
- the loader (`loadInterpretedScenesFromDisk`) takes the copy when it is of
  the scenes on disk and of this runtime's converter, and the scenes
  themselves otherwise, also when the copy cannot be read: their graphs are
  then written in memory, each when it starts. The deployed set's
  fingerprint is the scenes', as before;
- `stored_graphs.nim` writes it: when the frame starts, before the runner
  (a start that finds the copy loads it at once, and converts nothing), and
  at every reload (a deploy, a save on the frame, an install from the
  store), on the thread that runs the scenes' JavaScript. Only the graphs
  that changed are written again;
- a frame with no graph starts no converter and keeps no copy; one whose
  scenes are gone loses it.

**An uploaded set the same way.** A set a plane pushes or someone uploads
(`state/uploaded.json`) that holds graphs, because its sender does not
convert, stays as it was sent: that file is what the frame hands back
(`getUploadedScenePayload`) and what a start reads again. Its graphs run
from a copy of their own, `state/uploaded_as_apps.json` with its
`.meta.json`, written when the set comes (on the runner, which runs the
scenes' JavaScript) and found again at a start; only what changed in a set
is written again, a set with no graph has no copy, and the copy goes when
the set does. `scenes.nim` asks through a hook that `stored_graphs.nim`
sets (`uploadedGraphsAsAppsHook`): the one place an uploaded set is parsed,
`updateUploadedScenesFromPayload`, for an upload, a start and a deploy that
took scenes out of the set alike.

The frame logs `graphs:asApps` with the set (`scenes` or `uploaded`) and
the ids written, kept and left.

**A board writes the app over the graph.** An ESP32 keeps one scene a file
(`embedded/esp32/README.md` "One scene at a time") and has no editor of
diagrams, so it keeps no copy. The first time its runtime reads a graph off
its slot (`loadScene` in `embedded_runtime.nim`: the scene that opens, and
one it embeds), `slot_graphs.nim` writes the app and hands it to the store
(`fos_scenes_rewrite` in `fos_scenes.c`), where it takes the graph's place:
a new slot, the index switched, and the render task's own row with it, so
the load that is under way reads the app's files from the new slot. Every
read after that is the app's: a board that sleeps starts the converter once
a scene, not at every wake.

- The set stays the one the plane sent. Its etag, its source and the
  cloud's checksum are not touched, so a backend's next sync is still a 304
  and a cloud patch is still against the set the frame holds. A plane that
  sends the scene again as a graph (an older backend, a changed scene) has
  it written again the next time it is read; one that sends the app sends
  what the board wrote.
- Where the store takes no write, the app runs from memory. The firmware
  answers what to do with a graph (`fos_scenes_graph_answer`): write its
  app over it; or write nothing now and run the app from memory, its files
  with it, the graph still in its slot and asked about again at the next
  read (while a change waits for its apply or the store task writes; while
  the running image is an update not confirmed yet, below; and for a graph
  whose app the store had no place for: `/state` full, an app too big for a
  file). The log says which: `loadScene: "<id>" was a graph, its app
  written in ...` or `... is a graph, run as its app from memory (...):
  <why>`. An app run from memory is kept while the runtime lives (the last
  two, 192 KB of text at most, `keptApps` in `slot_graphs.nim`), so a scene
  opened again is not written again; a restart or a wake from deep sleep
  writes it again, the converter's half second and the app's text. Written
  again at every start, it was 2.5 s a start on a SenseCAP whose store was
  full, a megabyte of QuickJS each time, and a room asked again that refused
  Pixel toys by 10 KB a minute after it had run (2026-12-10).
- A graph with no app does not run. One the converter does not write, and
  one there is no room to convert now (0.875 MB and 5.25 times the app's
  text are asked for first, the app taken for the graph's text and an
  app's once more for each node after the first that runs it where the
  converter may write it once a node, "An app that several nodes run":
  `graphAppBytes`, `converterRoomFor`, the numbers below): its scene does
  not start and says why on the panel
  (`loadScene: "<id>" is a graph with no app: ...`). Before a graph is
  refused for room, what a render can rebuild goes (the glyphs, the
  interpreters idle between renders: the scene being left's), and it is
  asked again at the scene's next start. The former Weather sample (56
  nodes) asks 1.46 MB for its 105 KB app: 3.15 MB when each of its six
  panels was a copy (a 412 KB app), and 3.7 before the room was measured,
  below. Then, on a reTerminal E1002 (8 MB, 7.3")
  that had shown three other scenes it was 61 KB short and refused before
  that letting go, and was written with it (22 s, 11 of them the store's,
  2.1 MB the least ever free). A board that has less even then does not
  start the scene, says so, and runs such a graph as the app a plane
  sends it. **The room asked is what writes took** (2026-12-10, the PSRAM's
  least free during each write, a probe build on two boards): the former
  Weather sample 3,192 KB on an AMOLED 1.75" (4,834 KB free before it,
  1,642 KB at the least), the Scene store 1,209 KB and the Windows 98
  layout 839 KB on a CrowPanel Advance 7" (64 and 67 KB apps), Marble maze
  627 KB (23 KB). The ask before, a megabyte and six times the app, was 0.2
  to 0.5 MB over each, and refused the Windows 98 layout on the Advance 7"
  at every scene's start (1,408 KB free, 1,427 asked): the board's two
  800x480 frame buffers leave it 3.0 to 3.3 MB of PSRAM when a scene
  loads, the render reserve 1.5 MB of that, and its every scene went
  without the desktop. It asks 1,249 KB now. With its copies Weather asked
  more than an AMOLED that had run a while has (2,622 KB), and its app
  (403 KB) found no place on that board's `/state` either, so it was
  written again at each start; the panel's 66 KB written once, it is a
  105 KB app and asks 1,490 KB. What the converter
  refused and what the store had no place for are remembered by a hash of
  the graph's text, eight of them in RTC memory, so a sleeping board does
  not start the converter at every wake for a graph it refuses, and both
  are asked once more after any restart that is not a wake from deep
  sleep. The converter's words are the runtime's to keep while it lives
  (`slot_graphs.refusalOf`): a refused scene opened again names its node
  again, and one a board wakes to says only that the converter does not
  write it.
- Nothing is written on an image an update has not confirmed
  (`fos_ota_boot_unconfirmed`: the first boot after an update, until its
  first render): a reset before that goes back to the image from before,
  which may not read the app. The scene that opens that boot runs as its
  app from memory and is written the next time it is read. A board taken
  back to an older firmware by hand keeps the apps it wrote, and the set's
  etag still says the plane's: a firmware that does not read them shows
  their error until the plane sends the whole set again (a backend does
  after a scene is put on the board or taken off it by hand: the set is
  the board's own then).
- The slot the graph had is emptied by the sweep after the scene's load is
  done, never from the rewrite: an apply that is loading the scene still
  goes back to the file from before when the runtime refuses the new one.
- A set a board takes whole into the runtime before it is on flash
  (`loadScenes`: a backend's set that fits in memory) runs from memory,
  every scene of it, and no slot is read until the next boot: its graphs
  are written in memory, each when it starts ("A graph that starts"), and
  over their slots when they are first read off them.

**On a board** (a reTerminal E1002: ESP32-S3, 8 MB of PSRAM, a 956 KB
`/state`; the four graphs its backend had given it and three of the corpus's,
2026-12-09). What the board wrote of every one is what the planes' converter
writes of the same text, byte for byte.

| graph | its app | written in | of that, the store |
| --- | --- | --- | --- |
| Counter, 6.7 KB, 12 nodes | 9.0 KB | 1.4 s | 0.5 s |
| Big typographic clock, 42 KB, 21 nodes | 39 KB | 3.4 s | 1.2 s |
| Analog clock face, 58 KB, 19 nodes | 51 KB | 4.3 s | 1.6 s |
| Weather, 116 KB, 56 nodes | 412 KB | 21.9 s | not timed |

- The converter's own start is half a second (a graph it refuses: its load
  0.6 to 0.8 s the first time, 0.1 s after), a slot is written at about
  31 KB a second, and the rest is the converter's work and the app read back.
  An app's scene after that loads in 0.1 to 0.6 s with no converter.
- **An app was written once for each node that ran it** then, because a
  module kept its own values: Weather's six panels were six copies of one
  60 KB file, 412 KB where the graph was 116. That one fact was its 22
  seconds, its memory (of the 5.5 MB of PSRAM free before it, the least ever
  free went to 2.1 MB while it was written; 4.8 to 5.0 MB for the three
  others, and 4.9 MB for the Weather app's own start once written), and a
  set that went from 232 KB to 523 KB of a 956 KB `/state`. An app is
  written once now, however many nodes run it, unless a node needs a module
  of its own ("An app that several nodes run"): Weather is a 105 KB app.
- A restart reads the app straight off its slot. A scene inside a scene is
  written when its parent first draws it (the two of the corpus: 1.0 s and
  0.9 s). A refused graph is asked once a boot and not at a wake from deep
  sleep (three timer wakes, no converter). Booted as an update that is not
  confirmed yet, the board wrote nothing until its first render.
- A backend's forced sync after the four rewrites was a 304, and a scene
  changed on the backend after them came as a patch the board took (not
  `base_mismatch`). A cloud's patch was not run.

The converter is 34 KB of the firmware (33,888 bytes on the 8 MB S3 image:
its 27 KB and 7 KB of code around it, `docs/esp32-image-size.md`
"The graph converter on a board"), and what it let go is more ("What
went"). `test_slot_graphs.nim` holds the module (a graph
written once and read as its app after, what stays and why and what the log
says of it, the room asked for an app several nodes run, once or once a
node, a changed scene asked again) against a store that is a table; `test_fos_scene_store.c`
holds what the firmware's call relies on (a change says which slot its
scene is in now).

What holds it: `test_stored_graphs.nim` (the sums; what the converter does
not write; the scenes file byte for byte as it was; the copy run, kept,
rewritten for the graphs that changed, refused when another converter
wrote it or it is cut short; and one graph rendered through the loader
from the copy and with no copy, written in memory, the same pixels; and of
an uploaded set the same: the file as
sent, the copy run, a start that writes nothing, a changed set, a set that
went). The suites written for graphs (layouts, `<yield />`, `<Scene>`, taps
and keys through a layout, apps that subscribe to events, the windows, the
eight desktop samples, the rhythm of a split) run their graphs as the apps
written of them when they start, like any frame: there is nothing else to
run them as.

The scene renderer's snapshots (`e2e/run`) are of the apps too: the harness
starts the real runtime on the graphs of `e2e/scenes`, which writes them as
apps like any frame. Its Local Image fixtures name their pictures from the
folder the runtime is started in, so `makescenes.py` writes those paths
whole (see "What differs"); one snapshot is the app's words where it was
the node's, `dataDownloadUrl`'s failed download (`HTTP 404`, without the
reason phrase).

## What went

With 2026.12.4 the graph's runtime is out of the tree, on every host
(`docs/greenfield.md` step 1.7):

- the compiler and what it compiled to: `scene_compiler.nim`, the program
  kit and its natives in `interpreter.nim` (`programOp`), the seven program
  apps' JavaScript, the context the scenes without code shared, and the
  line tables that mapped an error in a code node's snippet back to its
  own lines (`js_runtime/source_map.nim`: a code node is a function of the
  written app's module, and an error names that module's line);
- the planner (`planner.nim`: image bounds and fusion; `set fusion` on the
  console and in the wasm runtime now switches nothing), the node cache
  (`cache_key.nim`, the spool of cached values), `node_config.nim`,
  `app_config.nim` and `app_capabilities.nim`;
- the Nim app registry (`apps/apps.nim`) and its generated loaders
  (`makeapploaders.py`, the backend's `codegen/app_loader_nim.py` and
  `apps_nim.py`, the `apploaders` step of every build), and the built-in
  Nim apps that only a graph ran: Color, Gradient, Opacity, Render SVG,
  Zoom and pan, Download Image, Download URL, Local Image, New image,
  Resize, Rotate, the camera snapshot and Chromium Screenshot (with
  `frameos.screenshot`, which was its capture). Their `config.json` stays: it is
  the editor's catalog and what the converter reads a node's fields from.
  Text, Split, Render Image and QR Code keep their module for the screens
  the runtime draws in Nim (the Wi-Fi hotspot's, the boot guard's, the
  runner's messages);
- the suites that held the graph's runtime to itself (the compiler's, the
  planner's, the node cache's, the program apps', the fusion differential,
  the Nim apps' own), and the second runs of the layout and window suites
  with their graphs written as apps first (`*_as_apps.nim`): every run is
  that run now.

What stays of a graph is its shape: `nodes` and `edges` in a stored scene,
the editor that draws them, `sceneNodes` / `sceneEdges` for a reader of a
scene's JSON, and the converter. An ESP32-S3's image is 153,792 bytes smaller
for it, 3,349,952 with the converter aboard and 249 KB of its slot free
(`docs/esp32-image-size.md` "The graph's runtime, out").

## What comes after

1. The helpers as a kit in the image, read once a context, for the start
   every converted scene pays in parsing them ("What differs").
2. The converter leaving the image would give back its 27 KB (34 KB with
   the code around it) and make every sender convert: a required upgrade
   stop ([upgrade-stops.md](upgrade-stops.md)), and no way left for a
   frame to run what an older backend sends it. Not planned.

What is still refused ("What is not written") is in no graph of the tree or
of the former samples; a stored graph that has one does not run until it is
written by hand as an app.
