# A scene that is one app

Most scenes are one JSX or JavaScript app drawn whole: a `render` event, the
app, and `render/image` stretching the app's picture over the canvas. Such a
scene is written as the app it is, and of the repo's 169 sample scenes 156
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

**A sample that has JavaScript apps of its own is one app; a sample made of
built-in nodes and code nodes alone stays a diagram.** The line is what a
sample is made of. Where its nodes only hand settings to an app, or an app's
picture to the canvas, the app is the scene and the diagram says nothing more.
Where the nodes are the scene, an app would write again in JavaScript what
they do already, and the diagram is the shorter way to say it:

| Stays a diagram | Nodes | Code in its code nodes | As one app |
|---|---|---|---|
| SD card image | 15 | 1 line | 142 lines |
| Slideshow with motion | 13 | 23 | 151 |
| Rich text, Rich text overflow (Split screen's) | 4, 2 | 29, none | 123 each |
| Image from URL | 17 | 2 | 55 |
| Keyboard test | 13 | 11 | 38 |
| Counter | 12 | 3 | 29 |
| Split screen | 8 | 8 | 24 |
| Render counter | 8 | 5 | 22 |
| Webcam (RTSP) | 7 | none | 15 |

With them the Chromium Screenshot (no app can run a browser) and the two
gallery pictures the Split screen holds: 13 of the 169 scenes. They are also
what there is to read of how a diagram is made: a flow with branches, events
that set the state, a split with a scene in each cell, a photo with a caption.

The other 156 scenes under `repo/scenes`, and the playground's Welcome, are
one app each, the app's files beside the `scenes.json` that names them
(`repo/README.md`). 100 of them were exactly the graph above. 11 were that
graph with the scene's state wired into the app's own fields by state nodes (Color cycling, Countdown, DVD Logo Bounce,
Flights Above Me, Flip clock, Marble maze, Nixie clock, Pixel toys, Sand,
Visited World Map, Word clock): their apps read the scene's fields from
`app.state` now and declare none of their own for them. 17 were several
apps of the scene's own in a row, rebuilt as the one that draws:

- a feed and the panel that draws it (Weather dial, Weather horizon, Weather
  in words, Weather window, Weather year, World clock, Sun and moon, and the
  calendars: Agenda, Up next, Week planner, Year at a glance, Day agenda);
- a clock app in front of a panel (Analog clock face, Year progress, Big
  typographic clock);
- an event node, a small logic app and a `dispatch` of `render` beside the
  picture (Map's mouse wheel, Chess puzzle of the day's button).

5 were an app among built-in apps and code nodes, or an app of `repo/apps`
set up by its node, and are written again as one app:

- text drawn by `render/text` from code nodes, from a download (Github
  stars: `data/downloadUrl`, `data/parseJson`), an app's reply (MiniGPT) or a
  calendar's events as caret text (iCal agenda): the app draws its own text,
  as an `<svg>` or a JSX block;
- a `repo/apps` picture app with the scene's state wired into its fields
  (Chart, Calendar): the scene's copy of that app, taking those fields from
  the scene.

9 were a photo placed by `render/image`, or needed a QR code, and are one
app since an app can place its own photo, draw over it and make a QR code
(2026.12.3):

- a photo app under an image node with a placement (Google Photos, Immich,
  and the six gallery scenes of `repo/scenes/gallery`): the
  scene's copy of the app, saying `fit` to `frameos.fetchImage`;
- pictures of `data/qr` handed to a panel (Emergency card): the panel draws
  `frameos.qr`'s path.

5 drew something over a photo with a second node, and are one app that
draws it there itself:

- `render/text` with what the service said of the photo (Unsplash image,
  OpenAI image), or a caption app's picture under a second image node
  (Wikimedia Commons): the catalog's app as a module, called with the
  scene's fields, and the caption a band over the photo;
- a painter and the card an image node stretched over its painting (The
  news, painted; Weather, painted): two functions of one app, the card drawn
  over the painting, and the page itself where there is no painting.

3 wrote over their picture in letters with a line around them, which the UI
layer draws since 2026.12.3 (`stroke-2 stroke-black`, docs/jsx-ui.md "Text
and fonts"), and are one app that writes them itself:

- a message and a clock over an Unsplash photo (Message board): the
  catalog's app as a module, the sizes its code nodes worked out the app's
  own arithmetic, and the plain page of its own Unsplash copy (no key) the
  app's too, also when Unsplash does not answer;
- OpenAI's text over OpenAI's picture, both made once an hour by two cached
  nodes (Haiku of the hour): the catalog's two apps as modules, the text
  kept in the scene's state and the picture in the frame's assets with the
  hour they are for, and the frame's sleep the rest of the hour;
- a caption over an app's picture (Bird field journal): the app draws it,
  over its plate or in the middle of its bare page.

5 were a `render/split` around a picture and what is said of it, and are one
app that puts the picture in a box of the canvas (`box` beside a `fit`,
2026.12.3, docs/jsx-ui.md "A photo that is the picture") and draws the rest
on that canvas around it:

- a comic over or beside its title text, the split's margins worked out by
  an app of the scene's from the comic's size and the text's (XKCD): the
  same arithmetic gives the comic's box and the text's place, the comic
  asked of xkcd.com as JSON where two nodes read its feed, and the newest
  one kept in the scene's state for a frame that cannot reach it;
- a calendar's days as caret text beside a gallery photo (Split agenda): the
  agenda's lines are the app's own JSX, on a round panel broken to follow
  the circle as before, and the photo is an `<img>` held fifteen minutes on
  a host (the node's cache) and a box of the canvas on an ESP32, a new one
  each render there;
- a painter and its page as two apps under two image nodes, behind a node
  that asked for the key (Story, Word and Tarot of the day): the painter's
  app with the page as a module, the day's picture decoded into its part of
  the canvas, and why in its place when it cannot be made.

1 was a `render/split` with one app's picture under an image node in each
row (Weather: the current conditions over the hours over the days, six
panel nodes for its three layouts behind two branches): the forecast, the
icon set and the panel are modules of one app, which calls the panel once
a row with the config that row's node had and puts each answer, an SVG
document, in its row of one document. Nothing new was needed: a nested
`<svg x y width height>` is a viewport that clips, as a cell was.

What a node did for such an app, the app does:

- a state node into a field is `app.state.<name>`, under the scene field's
  name (Color cycling and Pixel toys read `quality`, which fed `pixelSize`);
- a code node or a clock app that handed the app the time is the app's own
  `Date` (Word clock, the three clocks above), written
  `new Date(Date.now())`: `Date.now` is what the snapshot harness pins;
- an app that fed the panel is a module of the panel's app, called from
  `get()` (`openMeteo.ts`, `worldTimes.ts`, `calendarFeed.ts`). An app from
  `repo/apps` in that place is a module as it is, called through its own
  `get` with the config its node had (`icalJson.ts`, the catalog's file byte
  for byte);
- a node's cache is the app's `frameos.remember` where it saved a request:
  what was asked, when, and the answer, asked again when either is out of
  date (Flights Above Me asks for the sky once in five minutes, the weather
  once in half an hour, a calendar once in a quarter). A request that failed
  is not kept, and its error is the picture's (the panel no longer draws
  "No weather yet" over the reason). Where a cache only saved a redraw, there
  is none (Visited World Map);
- an event node is the event's name under `events` in the app's
  `config.json` and a case in its `onEvent`; the node's filter is a test of
  `context.payload` (the button's `action`), the logic app its body, and the
  `dispatch` of `render` its `return true`;
- what one app set in the scene's state for the next to read is read after
  it is set: the calendars call their feed before they read `sampleEvents`;
- `render/text` is the app's own text, sized from the room it has
  (`context.imageWidth`, the panel over the render scale), where
  `overflow: fit-bounds` shrank a size that did not fit; `logic/setAsState`
  is `frameos.setState`, and a private field only the nodes wrote and read
  is gone with them (Github stars' `response`, iCal agenda's `events`);
- `logic/nextSleepDuration` fed by the scene's refresh-interval field is
  nothing: that field is the interval already (refresh_interval.nim);
- a `repo/apps` app set up by its node keeps its `config.json`: what the
  node's config set is the default there (Chart's axis color, a gallery's
  category), and a field a state node fed is taken from `app.state` over
  `app.config`, where the scene has it, so the app's own tests, which set
  `config`, still hold;
- `render/image`'s placement is the photo's `fit`:
  `frameos.fetchImage(url, { fit })`, still decoded straight into the canvas
  on an ESP32 (docs/jsx-ui.md "A photo that is the picture"). A scene field
  that fed the placement (Google Photos' Fit) is read from `app.state`, and
  one that fed the image node's background has the role `backgroundColor`;
- a picture the app holds between renders (the gallery scenes, on a frame
  that stays awake) is an `<img className="w-full h-full object-cover">` of
  the kept picture, placed at every render in the canvas as it is by then;
  such an app is `.tsx`, is told its canvas in the render scale's pixels,
  and asks its server for the panel's (times `app.frame.scale`);
- `render/text` over a photo is `frameos.draw(photo.image, <div>...</div>)`
  before the app returns the photo: a band with the text in it, no outline
  around the letters;
- a `data/qr` picture is `frameos.qr(text)`'s path in an `<svg>`, a module
  a whole number of the panel's pixels;
- a second image node that stretched an app's picture over the first (a
  caption, a card) is that app's JSX handed to `frameos.draw` over the
  photo. Where the first node failed and the second said why (no key yet,
  a painting that failed), the app catches the error, logs it and returns
  the page that says it: nothing is drawn over the frame's error picture;
- a caption `render/text` outlined over a photo is a band with the letters
  in it, see-through where the panel is fast and solid on e-paper (Unsplash
  image and OpenAI image, as Wikimedia Commons had been), and the field for
  the outline's width is gone;
- letters that are the picture's point, outlined over a photo, keep their
  line: `stroke-N stroke-<color>` on the text, the width the node's
  `borderWidth`. `overflow: fit-bounds` over a text of any length is a loop
  over `frameos.measureText`, the rows measured one by one, from the size
  asked for down until they fit;
- `render/split` is the app's own layout: a flex row or column per split,
  `gap-[..px]` and `p-[..px]` for its gap and margin (both in the app's
  pixels, which the render scale multiplies, as it did the node's);
- a node's cache of something that costs (an hour's OpenAI picture) is a
  record in the scene's state of what it is for and where it is, the
  picture a file of the assets (`fetchImage`'s `savedAs`) loaded with
  `frameos.loadAssetImage(path, { fit })`, the one before deleted, and
  `frameos.setNextSleep` for when the next is due. An ESP32 keeps no file of
  a picture it decodes as it arrives: there a render before the hour is out
  makes another;
- an image node in one cell of a split, beside cells that are not pictures,
  is the photo's `box`: `frameos.fetchImage(url, { fit, box: [x, y, w, h] })`
  (`loadAssetImage` the same) answers the canvas with the photo in that
  rectangle, the other cells are a UI drawn over it with `frameos.draw`
  that leaves the rectangle bare, and the app returns the image. A split's
  ratios are the app's arithmetic (`Math.round(W * 2 / 5)`), in the app's
  pixels. A node's cache of such a photo is a kept picture drawn as an
  `<img>` where one can be kept, and nothing on an ESP32, which decodes
  each render's into its box;
- an app that said whether there is a key, in front of a branch, is
  `frameos.getSetting(...)` at the top of `get()`, and the app that drew a
  page into an image node is a function that returns its JSX for the
  rectangle it is given (`page(app, w, h)`);
- an app that answers SVG markup (`frameos.svg`), drawn by an image node in
  each cell of a split, is called once a cell with the cell's size in its
  config, and each answer's `svg` goes into one document inside a nested
  `<svg x="0" y="..." width height viewBox>`: a viewport of its own, clipped
  to the cell (FrameOS 2026.11.4). A name (`id="bg"`, `url(#bg)`) is the whole
  document's, so each cell's gets its own. A split's cell is
  `Math.round(H * share / total)` high, the last one what is left. The
  panel's `width` and `height` are the panel's pixels: such an app is
  `.ts`, which the render scale does not divide.

**A sample that is one app says `"frameosVersion": "2026.12.3"` or newer in
its `template.json`**: the first FrameOS that reads `app`. The store lists it
for frames of that version on and installs it on no older one
(`repo_scenes.py check` refuses a template that does not say it). A frame
that has such a scene and goes back to an older FrameOS is still sent the
graph it stands for ("On the planes"), and the app draws there what it can:
the Emergency card leaves its codes out without `frameos.qr`, a photo whose
`fit` an older runtime does not read is asked of its server at the canvas's
size and shape (the galleries, Google Photos' cover), and a picture that
cannot go in a `box` is kept beside the canvas and drawn as an `<img>` of the
same page (the five above, which ask whether `frameos.measure` is there: the
two came together).

A field of the app's own that no scene sets stays in its `config.json` at
its default: a test's knob (`seed`, `msPerRender`, a clock's `at`), set by a
test or by the node of a scene written as a graph for it
(`e2e/scenes/pixelToys.json`, `jsxSquareKitchenSink.json`).

A new sample goes by the line above: one app when it has an app of its own, a
diagram when built-in nodes say all of it.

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
