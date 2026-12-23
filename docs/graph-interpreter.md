# A scene of nodes, run by JavaScript in the runtime

A scene's diagram (the nodes and edges in scenes.json) runs on an interpreter
written in JavaScript that ships inside the runtime, as bytecode in the
firmware. A scene of nodes is then what every other scene is, one app
([scene-apps.md](scene-apps.md)), and this is the app: its `get()` draws what
the nodes say, over the `frameos` calls any app has. Nothing is compiled or
written of the graph, the frame holds it as it was sent, and neither plane
does anything for it.

It replaced a runtime of its own (December 2026): a compiler that made a
JavaScript program of a scene's graph, the planner that fused photos into the
canvas, the node cache, and the built-in nodes as Nim apps. That was 101 KB of
the ESP32-S3 image ([esp32-image-size.md](esp32-image-size.md), "The graph's
old runtime"), and a second way to do everything an app does.

## The files

| File | What |
|---|---|
| `frameos/src/frameos/js_runtime/graph/core.js` | `link`: the nodes and edges as functions; drawing, a photo fetched for the node that shows it, node caches, the scene's own apps |
| `graph/draw.js`, `make.js`, `photo.js`, `motion.js` | its parts, the built-in nodes: what draws in its room; what makes a picture or fetches a text; Download Image and Local Image; Zoom & Pan |
| `graph/time.js` | the part for a scene's own code: `format(ts, pattern)` and `parseTs(pattern, text)` |
| `js_runtime/js_graph.nim` | the app made of a scene (`initGraphApp`), its interpreter started (`graphNamespace`), and its one native, `jsGraph` |
| `interpreter.nim` `initGraph` | a scene of nodes as that app: its own apps' files, its child scenes, what it listens for. The scene keeps the app and one node's id for its log lines, and no table of its nodes |

A part is read by the first node that needs it (`PART` in core.js): of the 60
sample diagrams about half need the core alone, and six the time helpers. They are global
scripts whose value is a function (the firmware's `JS_ReadObject` reads
that and a system app's module, docs/system-apps.md, and nothing else), and
`tools/prelude_bytecode.nim` writes them into the image, each deflated by
itself (46.3 KB of bytecode as 26.5). An interpreter's start inflates the
files it reads with the ROM's tinfl (`runtime.nim` `imageInflated`, the door
the system apps' bytecode comes through too): 13 ms for the core and about
2.5 ms a part on an ESP32-S3, the inflated bytes let go once QuickJS has read
them ([esp32-image-size.md](esp32-image-size.md), "The graph interpreter's
bytecode, deflated"). A host has the files as source, or under
`-d:frameosPreludeBytecode` reads the same deflated bytes with zippy.

## How a graph runs

- **`link(graph, mods)`** makes a table of the nodes and nothing more. A
  node's work is made when it is first asked for (`valueOf`, `flowOf`) and
  kept: a function that asks the nodes feeding it. `V(id)` is a node's value,
  `F(id)` the flow from a node: a loop over its `next` edges, so a long flow
  is no deep stack.
- **Four ways in**, which `js_graph.nim` calls: `get` (the render events),
  `flow` (the event nodes of any other event; the interpreter in Nim asks only
  for what they name, so `sceneListensTo` and the keys' walk are as they
  were), `onEvent` (the scene's own apps that hear it by their config.json),
  `save` ("What outlives the interpreter").
- **A code node and a snippet on an edge** are compiled one by one
  (`jsGraph(5, …)`), under the name `<frameos:code:ID>`. One that does not
  compile is its node's log line and its type's zero; the rest of the scene
  runs.
- **The time helpers of that code** are JavaScript too: `now()` is the core's,
  `format` and `parseTs` a part (`graph/time.js`) read when a text that is
  compiled names one. They are globals of the scene's context, as they were
  when they were natives over the chrono package, and they give what chrono
  gave, rule for rule and error for error: `test_js_runtime_helpers.nim`
  holds them to chrono itself over every token, the patterns the samples ask
  for and random times in zones with summer time. `format` asks the runtime
  only where the frame's zone stands at that time (`jsGraph(15, …)`: the
  offset, the zone's name, what it is called then). A change to a token is a
  change there, in the test and in the tables of
  [js-apps-and-code-nodes.md](js-apps-and-code-nodes.md) and the scene guide.
- **The scene's own apps** are modules of the interpreter's, a folder a node
  (`clock/app.ts`, `clock~2/app.ts`), each with a `frameos` of its node's
  (`__frameosFor`, put on the file's first line): what it fetches is placed as
  the image node it feeds says, what it remembers is its own. One that does not
  compile fails its node. The scene asks for what its apps ask for
  (permissions, settings): the union, as a scene's tags say it.
- **An error names the node that failed** (`S.at`): `nodeId` and
  `sourceNodeId` on its log line, which is how the editor marks it.
- **A failed input** is a log line, and the node runs without it: the field as
  the node set it, an image's the error in words, a code node's argument the
  zero of its type. A code node's value made so is not cached.
- **A cached node that cannot be made anew keeps the data it had** (`cached`,
  `last`): its app threw, or something that feeds it could not be had (an
  input that failed, or a Download URL that answered with its error). The log
  says so with the time of the value kept, the cache stays run out, and every
  render asks again. A calendar whose network is gone shows the events it
  knows: it drew an empty month over them for days (2026-12-12). Not so for a
  picture, which has rules of its own (below); for an input that was made and
  is another one now, since the old value answers another question; nor for a
  value there was no memory for beside the old one, which then goes. A node
  with no cache has nothing to keep.

## Drawing

- What a render draws goes into its canvas in the order it is drawn. `S.room`
  is where the node that runs draws: the canvas, or a split's cell.
- **A UI** (JSX from an app) is not drawn there: it waits, and is what the
  render returns, laid over the canvas, so its handlers live. It is fitted to
  the panel's colors in its room once it is drawn (`fitGraphUis`).
- **A scene node** runs its scene where it stands in the flow, in the node's
  room: one scene a node, made when the scene starts, on its own rhythm
  ([scene-rhythm.md](scene-rhythm.md)). `get()` names it and goes on; it is
  drawn when the render's JavaScript is done (`runGraphScenes`), or before a
  node that draws over its room and before a UI is handed on (`settle`).
  The background owed is painted around such cells, never under them
  (`payAround`): a panel that is not due keeps its pixels.

## On a board with no room for a second picture

A reTerminal E1004 has 1.7 MB left beside its 1200x1600 canvas, and a picture
that size is 7.7. What the planner did for a graph there, and what is done
here (`tests`: "Held to the boards", below):

- **A photo is decoded where it is shown**: straight into the canvas, into the
  split's cell (a `box`), or into the picture a New image draws (`into`).
- **The size a photo is asked for** comes from the node that shows it, through
  a resize, a turn, an opacity and a zoom (`asks`): a 12-megapixel photo behind
  a resize to 200x100 never is 12 megapixels.
- **An opaque color or gradient** wired into an image node is painted there
  (`opaque`); an SVG that is the whole render is the runtime's to draw, over no
  background when it covers it.
- **An error in words** is painted where the picture would be. (Made as a
  picture first it was the whole of an E1004's memory.)
- **A picture only one node wanted** is changed where it is (made clearer,
  turned half way) and let go as soon as it is drawn from (`passing`, `drop`),
  not at the end of the render.
- **A picture of the graph's own** is as large as asked where it fits with
  room beside it, else what a decoded picture may have (`jsGraph(7, …)`).
- **A cache keeps a photo only into memory to spare** (`spare`,
  `keptSpareBytes`), and never in the place of one kept for another node.
- **With no room it is decoded into its room at every render, and it is the
  same photo while the cache holds.** One of the scene's own apps is not run
  for it: the photo it answered with is fetched again (`replay`), or an app
  that picks at random showed another under the words of the last. An app that
  painted over its photo, or put more than one together, is run. An address
  that redirects is asked where it led (`bring`, `M.from`; not with headers of
  the app's, which were for the address it named), and where it was first when
  that has gone. Local Image does not step on, and does not use up the step
  its `stepStateKey` asks for (-1 the picture before, 0 the same one).
- **Such a photo is not kept on the SD card.** Both ways were built and
  measured on an E1002 set up as an E1004 (#1376, 2026-12-17). The download
  kept there is decoded again at each render, and the decode is the half
  minute a 2 MB photo takes. The decoded pixels are read back in 5 s, but
  writing them made the first render 7 s longer, and only a board that stays
  awake, has a card and draws the same large photo again gains by it.

## Little stack under an app

A board's render task has about 27 KB of stack between where a render starts
and where JavaScript stops ([esp32-memory.md](esp32-memory.md), "Where
JavaScript stops"), and a layout, a split in it, the scene in its cell and
that scene's app share it. Drawn where it stood in the flow, a scene node had
two interpreters above its scene's app, and the Agenda and Word guess in a
split in a layout ended in `stack overflow` on a SenseCAP. So a scene waits
until the interpreter that named it is off the stack, few functions stand
between `get` and an app's own code (`runOwn`, `call`, `cached`), and the test
"the stack under a render" counts them.

## What outlives the interpreter

A board short of memory lets an idle interpreter go, an E1004 before every
render. What nodes keep is then written down (`save`: the caches, where a view
is, a stream read again) and kept by the runtime with the pictures it names
(`saveGraph`), and the next interpreter takes it back. A feed cached for an
hour is not fetched again for it. A frame about to sleep saves nothing, as
before.

## What differs from the runtime before it

- A node's cache no longer spills a picture to the SD card: a photo that does
  not fit is decoded again.
- One cached photo covering rooms of two sizes is decoded for each, where the
  first room's was enlarged or cropped for the others.
- A photo in a cell beside a scene node is fitted to the panel's colors like
  every other.
- A Download URL that fails on a Pi says "HTTP 404" where its text was
  "HTTP 404 Not Found": what an ESP32 always said.
- A feed read as a stream is read again whenever it is downloaded again. The
  cache of the node it feeds went by the body's bytes, and kept its events
  while those were the same; now it goes by the download. On purpose: the
  events from now on are others an hour later, whatever the feed, and Google
  Calendar writes the second of the download into every event (`DTSTAMP`), so
  its feeds never were the same. What it costs is the reading: an estimated 4
  to 5 s of an ESP32-S3 for 6 MB, next to nothing for a usual one.
- The per-node lines of the debug profile are not made.
- `data/chromiumScreenshot` does not run: no app has a browser.

## Tests

- `frameos/src/frameos/tests/test_graph_interpreter.nim`: every graph of
  `docs/graph-fixtures.json` (139: every built-in node, placement and blend
  mode, photos, caches, splits, scenes in scenes, taps) and of `e2e/scenes`
  (83), held to the state after each step, the sleep asked for and each
  picture as the mean colors of its 8x6 tiles
  (`tests/fixtures/graph-held.json`); as a host, with photos decoded as a
  device does, and as a board (the fit on, render memory for two pictures of
  the canvas). The record was written on 2026-12-16 from a run in which every
  graph drew the same pixels on this and on the runtime before it.
  `FRAMEOS_GRAPH_RECORD=1` writes it again: after a change meant to change a
  picture, and after reading what changed in it.
- **Held to the boards**, once, before the old runtime went: the browser
  runtime under a board's own memory ceiling, old beside new, over those
  graphs, the sample diagrams and 47 scenes of 12-megapixel photos (chains of
  turns, resizes, fades, blends, splits), on an E1004 both ways up, an E1002
  and a SenseCAP: 2,948 renders. None failed on this alone, 128 on the old one
  alone.
