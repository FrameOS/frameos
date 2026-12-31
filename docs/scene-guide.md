<!-- The scene-writing guide. People read it here; the scene AI and the app AI
on FrameOS Cloud and on the self-hosted backend read it in their prompts, and
both MCP servers serve it as `scene_guide`. After editing, run
`python3 frameos/tools/generate_scene_guide.py`: it refreshes the generated
regions below and the copies in backend/app/utils/scene_guide_gen.py and
cloud/apps/auth-web/src/lib/ai/scene-guide.gen.ts (the backend tests run its
--check). Write it for whoever has never seen a scene, and keep it to rules
that hold on every device. -->

# Writing FrameOS scenes

A FrameOS scene is a JSON graph that draws one screen. The same scene runs on
a Raspberry Pi with an HDMI or e-ink panel, on an ESP32 with a few MB of
memory, and in the editor's preview in a browser. These rules hold on all of
them.

## A scene

A scenes file is a JSON array of scenes. Each scene is
`{ id, name, nodes, edges, fields, settings, apps?, customEvents? }`, or,
when the scene is one JavaScript app drawn whole, `{ id, name, app, apps,
fields, settings, customEvents? }` (see [A scene that is one app](#a-scene-that-is-one-app)):

- `id`: a unique string, kept stable across edits. `name`: shown to people.
- `settings.execution` is always `"interpreted"`.
- `settings.refreshInterval`: seconds between renders, the scene's default
  cadence. Never below 3600 when the scene calls a paid API (an image or text
  model) unless the person asked for it.
- `settings.backgroundColor`: the hex color every render starts from. Set it.
- `settings.icon` (optional): a small picture of the scene for the lists that
  show it without its picture (the frame's scene switcher, desktop layouts,
  the editor's lists). ONE SVG path `d` string in a `0 0 24 24` box, at most
  1024 characters, starting with `M`, filled (nonzero) with the color of the
  text around it: no colors, strokes, transforms or other elements. A solid
  icon from a 24 px icon set (Material Design Icons, say) fits as it is, for
  example `"M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"` for a house. Anything else is
  ignored, and the lists keep their own placeholder.
- `settings.category` (optional): the scene's category by its name, which a
  desktop layout groups its list of scenes by. Pick one of the store's:
  `"Photos"` (the owner's photos or a photo service), `"AI sample images"` (the
  FrameOS gallery's AI pictures, to try a frame with), `"Video"` (films and video clips
  it plays), `"Audio"` (music, radio or voice memos it plays or records), `"Clocks & time"` (clocks, timers,
  the year at a glance), `"Calendars & agendas"`, `"Weather"` (real
  forecasts), `"Transit"` (departures from public transport stops),
  `"Home & dashboards"` (a smart home, data, charts, maps, stats
  from a service), `"Games"`, `"Fun & animations"` (comics, toys,
  animations), `"Notes & tools"` (to-dos, notes, drawing, practical tools),
  `"AI & generative"` (made by an AI service), `"Demos & examples"` (a demo,
  made-up data or a building block), `"System"` (only for one of the frame's
  own apps, such as a file manager, a terminal or a reader, which a frame
  lists first); a layout's is `"Multi app layouts"`,
  `"Single app layouts"` or `"Device layouts"` (one made for a device, which
  `settings.devices` names: `["seeed_reterminal_sticky"]`). Write the name exactly. Which screen a scene is for
  is no category: the store reads that from the scene itself (a
  `refreshInterval` under a second needs a fast screen).
- `settings.needs` (optional): what the scene needs of a frame, when the store
  would read it wrong from the scene: a list of `"fast"` (a fast screen),
  `"touch"` (taps or a mouse), `"keys"` (a keyboard), `"buttons"` (the frame's
  buttons), `"video"` (it plays video), `"sound"` (it plays sound with no
  picture, `frameos.audio`). Leave it out and the store works it
  out (a `refreshInterval` under a second is `"fast"`, a `frameos.video` call
  is `"video"`, a `frameos.audio` call `"sound"`). Set it when the scene adapts: a game that animates on an LCD
  and turns into a slow puzzle on e-paper says `["touch", "keys", "buttons"]`.
  A list you set is the whole answer: a scene that plays video names
  `"video"` in it.
- `settings.round` (optional): `true` when the scene works on a round screen
  (see [Round panels](#round-panels)): the store shows it as "Round screen"
  and gives it first to round frames. Code that reads `context.round` or
  `app.frame.round` says so by itself; set it on a scene with no code of its
  own that already reads well in a circle (a photo filling the screen, a
  centred clock), and `false` on one whose code reads it but should not be
  offered there.
- `settings.opens` (optional): the kinds of file the scene opens, by their
  extension, as one text: `"pdf"`, or `"txt md json"` for several. The
  frame's Files app opens such a file in this scene: it switches to it with
  `state: { file: "<storage>:<path>" }` (`"assets:Books/Dune.epub"`, the
  storage an id of `app.frame.storages`). A scene that says it opens files
  gives itself that public field (`"name": "file"`, `"type": "string"`,
  `"access": "public"`, `"persist": "memory"`), and on its next render opens
  the file and sets the field back with `frameos.setState('file', '')`.
- `fields`: the scene's state fields (see [Fields and state](#fields-and-state)).
- `apps`: JavaScript apps the scene carries with it (see [JS apps](#js-apps)).
- `customEvents`: events of the scene's own (see [Events](#events)).

When you change an existing scene, keep its id, its node ids and everything
you were not asked to touch exactly as it was, and keep its fields so the
values people saved still apply. Change the minimum that does what was asked.

### A scene that is one app

Most scenes are one JS app whose `get()` returns the whole picture (usually
JSX from an `app.tsx`). Write such a scene as that app: `"app": "<key>"`
naming the entry of its own `apps` map, and no `nodes` or `edges`.

```json
{
  "id": "calculator",
  "name": "Calculator",
  "app": "calculator",
  "apps": { "calculator": { "sources": { "app.tsx": "…", "config.json": "…" } } },
  "fields": [],
  "settings": { "execution": "interpreted", "refreshInterval": 3600, "backgroundColor": "#000000" }
}
```

The app is the scene: its `get()` is the picture, drawn over the whole
canvas, its `onEvent` hears the events it subscribes to, and its handlers run
on taps and keys. The scene's `fields` are its fields: declare them on the
scene and read them from `app.state.<name>` (the app has no node, so nothing
sets its own `config.json` fields: they keep their defaults).

`app` must name an app of the scene's own `apps` (never a catalog keyword
such as `render/text`), and a scene with nodes ignores `app`. When the scene
needs more than that one app (a second app, a code node, an event flow, a
cache, a value wired into the app), write the graph instead. When you change
a scene that is one app, keep it one app unless what was asked needs a
graph.

## Nodes

Every node is `{ id, type, data }`. Positions are optional.

| type | `data` | what it does |
|---|---|---|
| `event` | `{ keyword }` | Starts a flow when the event happens. Every scene has one `render` event node; the render flow starts there. |
| `app` | `{ keyword, config, cache? }` | Runs an app. `keyword` is a catalog app (`render/text`) or a key of the scene's `apps` map. |
| `code` | `{ codeJS, codeArgs?, codeOutputs?, cache? }` | One JavaScript expression (see [Code nodes](#code-nodes)). |
| `state` | `{ keyword, value }` | Outputs the scene field named `keyword`; `value` is its default, as a string. |
| `dispatch` | `{ keyword, config }` | Sends an event when the flow reaches it: `render` for another render, `setSceneState`, `setCurrentScene` or a custom event. `config` is the event's payload. A node of its own, never an app keyword like `dispatch/render`. |
| `scene` | `{ keyword, config }` | Draws another scene, by its id, inside this one (usually in a `render/split` cell). |

`cache` on an app or code node is
`{ enabled, inputEnabled, durationEnabled, duration }`: keep the output until
the inputs change (`inputEnabled`), until `duration` seconds have passed
(`durationEnabled`), or both. Cache every network fetch on a sensible
schedule.

## Edges

Every edge is `{ id, source, target, sourceHandle, targetHandle, type }`, and
both ends must be nodes of the scene. There are two kinds:

- **Flows** (`type: "appNodeEdge"`, `sourceHandle: "next"` →
  `targetHandle: "prev"`): every `event` node starts one, and the frame runs
  its nodes in order. The render flow starts at the `render` event node and
  holds the render and logic apps that draw; a flow from another event
  (`button`, `tap`, a custom event) holds logic apps and `dispatch` nodes. A
  flow is one straight chain: never point two `next` edges at one `prev`. The
  apps in the render flow draw on one shared canvas, in order, so never pass
  the canvas between them through fields.
- **Values** (`type: "codeNodeEdge"`, `sourceHandle: "fieldOutput"`): a node's
  output into an app field (`targetHandle: "fieldInput/<field>"`) or into a
  code node argument (`targetHandle: "codeField/<arg>"`). Code, state and data
  nodes connect only this way, and their source handle is exactly
  `fieldOutput`, never `fieldOutput/<name>`.

Data apps (category `data`) are never in a flow; they feed values.
Images are values too: to show one, put a `render/image` app in the render
flow and wire the image into its `image` field. Never put a data app that
makes an image straight into the render flow, and never keep an image in
state.

A field of type `node` (`logic/ifElse`'s `thenNode` and `elseNode`,
`render/split`'s `render_functions`) is an edge, never config:
`sourceHandle: "field/<name>"` on the app → `targetHandle: "prev"` on the node
it runs. A split's cells are `field/render_functions[row][col]`, counted from
1 and within its `rows` × `columns`; a cell runs a render app or a `scene`
node. A `scene` node takes the embedded scene's state on
`fieldInput/<stateField>`.

## Apps

An app node's `keyword` must be an app that exists: look each one up in the
app catalog before you use it, with its exact field names, types and options.

- `config` keys are field names of that app, and every value is a string:
  `"12"`, `"true"`, `"#ff0000"`. A `select` field takes one of its options'
  values.
- A required field without a default is set in `config` or fed by an edge. An
  image field (`render/image`'s `image`) is always fed by an edge.
- Outputs are typed. An image goes only into an image field; text and JSON go
  only into other fields; a float goes into a float field and an integer into
  an integer field.
- Catalog apps with a `repo/apps/<folder>/<name>` keyword are JavaScript app
  templates, not keywords a frame knows. A scene uses one by copying it into
  its own `apps` map under `<name>`, with the template's `name`, `category`,
  `description`, `fields`, `output` and `sources`, and
  `"origin": "repo/apps/<folder>/<name>"`; its nodes then use `keyword: "<name>"`.
  The editor and the scene AI do this for you; anything else that writes scene
  JSON does it itself.
- Prefer an app that exists to one you write. Weather, photos, calendars,
  the time, AI text and images, home sensors and charts all have catalog apps,
  tested on every kind of frame: search the catalog for the subject before
  writing a JS app or a code node, and to change a scene, add the app that does
  the new part rather than rewriting an app that is already there.
- When no app fits, build the logic from code nodes and generic apps
  (`render/text`, `render/image`), and draw what the scene works out (a dial,
  a grid, a chart of its own, a dashboard) with a `.tsx` JS app that returns
  JSX (see [Drawing with JSX](#drawing-with-jsx)).

Apps used often: `render/image` (an image into the canvas, with `placement`
cover, contain, stretch, center…), `render/text` (wrapping text, with
`richText: "basic-caret"` for caret styling), `render/svg` (fixed SVG markup
someone pasted, never markup a scene builds), `render/gradient`
(`startColor`, `endColor`, `angle`), `render/color`, `render/split` (`rows`,
`columns`, cells as above), `data/downloadUrl` (a URL's
body as text), `data/parseJson`, `logic/setAsState` (a value into state,
`stateKey` plus `valueString` or `valueJson`) and `logic/ifElse`. For the
time as text, copy the `repo/apps/text/clock` JS app into the scene: its
`format` takes the code-node tokens (`{hour/2}:{minute/2}`,
`{weekday} {day} {month/n}`). For a chart,
copy the `repo/apps/image/chart` JS app into the scene: line, bar or area, from
a `data` field, wired into `render/image`. `render/color` and `render/gradient`
fill the whole canvas and hide whatever was drawn before them, so they go first
in the render flow.

## Fields and state

The scene's state is a JSON object every node can read. `fields` declares the
part people can see and change:
`{ name, type, label?, description?, value, options?, access?, persist?, required?, role?, settingsKey? }`.

- Types: `string`, `text`, `float`, `integer`, `boolean`, `color`, `date`,
  `json`, `node`, `scene`, `image`, `font`, `select`, `path`.
- `value` is the default, written as what it is: a number for `integer` and
  `float` (`600`), `true` / `false` for `boolean`, text for the rest
  (`"Brussels"`). An app node's `config` is written the same way. Text
  (`"600"`, `"true"`) is still read everywhere, but is not what to write.
- `options` (select only) is a list of strings, `["dark", "light"]`, or of
  `{ "value": "dark", "label": "Dark mode" }` pairs. State and config always
  hold the value, never the label.
- `access: "public"` and `persist: "disk"` make a field something people
  customize, and it keeps their value across restarts. Prefer them for
  anything a person would want to change.
- A `state` node outputs one field: `data.keyword` is the field's name and
  `data.value` its default as a string. Use one state node per consumer, so
  the diagram stays readable.
- Every scene has a public `refreshInterval` field ("Refresh interval
  (seconds)", read as `state.refreshInterval`), whose default is
  `settings.refreshInterval`. Never add your own interval field, and never use
  `logic/nextSleepDuration` to make the cadence configurable: that app sets the
  sleep after one render only. When the interval deserves its own label
  ("Seconds per image"), declare one `float` field with
  `"role": "refreshInterval"`; its value is then the interval.
- `settings.backgroundColor` is what shows wherever nothing is drawn: the bars
  around a photo shown whole (`contain`) on a screen of another shape. To let
  people pick it, declare one `color` field with `"role": "backgroundColor"`;
  its value is then the background. Never paint the bars yourself with a
  full-screen `render/color` before the image: the background costs nothing
  when the picture covers the screen, a fill always does.
- A scene that wants the whole panel, with no bar or dock of the frame's
  layout around it (a book, a photo, a big clock), sets
  `settings.fullScreen: true`. To let people choose on the frame, declare one
  public `boolean` field with `"role": "fullScreen"` ("Full screen", `value`
  `"true"` or `"false"`); its value then decides. It is a request: the layout
  gives the panel where it can.
- A scene drawn inside another (a `scene` node, such as a split's panel)
  renders on its own `refreshInterval`, and in between the frame shows the
  picture it drew last time. A split made in the editor renders at most as
  often as its own interval, and waits longer when none of its panels is due
  by then. `logic/nextSleepDuration` (or `frameos.setNextSleep`) inside such a
  scene sets when that scene renders next, not the frame.

## Code nodes

A code node holds one JavaScript **expression** in `data.codeJS`. Wrap
several statements in an immediately called function that returns the value.

- It has exactly one output: one `codeOutputs` entry, `{ name, type }`, with
  type `string`, `json`, `integer`, `float` or `boolean`. It cannot output an
  image, and it never builds SVG markup as a string: a drawing is a `.tsx`
  JS app returning JSX ([Drawing with JSX](#drawing-with-jsx)). A code node
  can work out the numbers and text that app draws and feed them into its
  fields.
- An argument exists only when it is declared in `data.codeArgs`
  (`{ name, type }`) and fed by an edge into `codeField/<name>`. Arguments are
  constant bindings: `const lat = Number(lat)` is an error, write
  `const latNum = Number(lat)`. Never name one `state`, `args`, `context`,
  `console`, `parseTs`, `format` or `now`: the code would see the global.
- The only globals are `state.<field>`, the arguments, `context` (`event`,
  `payload`, `loopIndex`, `loopKey`, `hasImage`, `imageWidth` /
  `imageHeight`, the canvas being drawn on, undefined outside a render, and
  `round`, true on a round panel's whole canvas),
  `console.log/warn/error`, and three time helpers: `now()` (seconds since the
  epoch), `format(ts, pattern)` (text in the frame's time zone) and
  `parseTs(pattern, text)` (seconds).
- There is no `frameos` object, no `fetch` and no HTTP in a code node. Fetch
  with a data app (`data/downloadUrl`, `data/parseJson`…) and wire its output
  into an argument. `Math`, `JSON` and `Date` work, but take local time from
  `format(now(), …)`.

`format()` and `parseTs()` patterns use curly tokens, and letters outside the
braces are copied as they are (`"HH:mm"` prints `HH:mm`):

| token | output |
|---|---|
| `{year/4}` `{year/2}` | `2026` / `26` |
| `{month/2}` `{month}` | `08` / `8` |
| `{month/n}` `{month/n/3}` | `August` / `Aug` |
| `{day/2}` `{day}` | `05` / `5` |
| `{hour/2}` `{hour}` | `09` / `9` (24 h) |
| `{hour/2/ap}` `{hour/ap}` `{am/pm}` | `09` / `9` / `am` (12 h) |
| `{minute/2}` `{second/2}` | `05` / `07` |
| `{weekday}` `{weekday/3}` `{weekday/2}` | `Monday` / `Mon` / `Mo` |

`format(now(), "{hour/2}:{minute/2}")` gives `09:05`;
`Number(format(now(), "{hour}"))` gives `9`.

## JS apps

A JS app is a small TypeScript or JavaScript module that runs on the frame in
QuickJS. A scene carries its own in the top-level `apps` map:

```json
"apps": {
  "myPanel": {
    "name": "My panel", "category": "data", "description": "…",
    "fields": [{ "name": "city", "type": "string", "value": "Brussels" }],
    "output": [{ "name": "image", "type": "image" }],
    "sources": { "config.json": "…the same name, category, fields and output…", "app.ts": "…" }
  }
}
```

and its nodes use `keyword: "myPanel"`.

**Files.** `config.json` and `app.ts` (or `.tsx`, `.js`, `.jsx`; an app that
draws is `app.tsx`), plus any
helper modules and `.json` data files, imported with relative paths
(`import { row } from "./lib/row"`, `import icons from "./icons.json"`). Only
the app's own files resolve: no npm packages, no `require()`, no dynamic
`import()`. JSX works only in `.tsx` / `.jsx` files. Split an app when
`app.ts` passes a few hundred lines, or when data would swamp the code. Keep
apps small: a scene carries a copy of every app it uses, and an ESP32 keeps
all its scenes in 512 KiB.

**Exports.** Where the app's node sits decides which function the frame
calls, and it calls no other:

- A node that feeds a field (`fieldOutput` → `fieldInput/<field>`) calls
  `get(app, context)`. That is a `data` app: `get` returns the value its
  `output` names, a string, JSON, or for an image JSX (an `<svg>` or a UI,
  from an `app.tsx`) or an image from `frameos.fetchImage`. To show an
  image, wire it into `render/image`'s `image` field.
- A node in a flow (after an event node, `next` → `prev`) calls
  `run(app, context)`. That is a `logic` app: `run` returns nothing and acts,
  with `frameos.setState`, `frameos.setNextSleep` and the like.
- So a `get()` app in a flow does nothing, and a `run()` app feeding a field
  gives an empty value. Write the one its node needs.
- A button that changes the picture is a flow of its own: the `button` event
  node, a logic app, then a `dispatch` node with `keyword: "render"`. The
  app's `app.ts` is
  `export function run(app) { frameos.setState("revealed", !app.state.revealed) }`,
  and the render flow reads `revealed` from state. `logic/setAsState` does the
  same for one value without a JS app.
- Never make a JS app with category `render`: it draws nothing.
- `init(app)` is optional and runs each time the app's interpreter starts:
  once per scene on a Pi, before every render on an ESP32 and in a preview
  running as one.
- `onEvent(app, context)` is optional and needs no wiring: it hears the events
  listed in the app's `config.json` as `"events": ["button"]`, or `["*"]` for
  everything but pointer motion. `context.event` is the name and
  `context.payload` what it carries. Return `true` to draw the scene again.
  An app that pages (the next effect, photo or page) lists `"back"` and
  `"forward"` with `"swipe"` and takes `forward` as next and `back` as
  previous: on a touch screen a swipe that starts within 24 px of the left or
  right edge, where most swipes start, never reaches it as a `swipe`; the
  frame makes it `back` (in from the left) or `forward` (in from the right).
  An app that hears only `swipe` ignores most of the swipes made on it.
- `frameos.dispatch(event, payload)` sends an event as a `dispatch` node does,
  from a JSX handler, `onEvent` or `run`. `frameos.dispatch('sceneSwitcher')`
  opens the scene list and `'sceneSettings'` the settings of the scene showing.
  Frames older than 2026.11 ignore it.

**What the app sees.**

- `app.config`: its fields, with what the node's config and edges set.
- `app.state`: the scene's state, read by key. Write it with
  `frameos.setState(key, value)`. `app.config`, `app.state` and `app.frame`
  are read only; an object or a list read from them is a copy of the app's
  own, to change and save with `setState`.
- `app.frame`: the frame, read only: `width`, `height` (always set, also in
  the preview), `rotate`, `timeZone`, `assetsPath`, `debug`, `embedded`
  (true on an ESP32, and in a preview running as one), `fast` (false where
  each change costs a refresh, as on e-paper today: animate, follow a finger
  and show presses only where it is true), `paper` (true on a panel that
  draws in inks, e-paper: every other shade is dots of them, so nothing small
  or thin in a grey or a pale color there; it says the look, `fast` says the
  speed) and `color` (false on a black and white or grey panel: high contrast
  there, and only there), which say the frame's panel the same way in `get()`,
  `init()`, `onEvent`, a handler and after an `await`, and `batteryPercent`
  (0 to 100) and `wifiRssi` (dBm, null on an ESP32 that is on no network),
  which are undefined wherever the frame cannot tell (a Pi, the preview, an
  ESP32 with no battery), so draw them only when they are numbers.
- `app.nodeId`, `app.nodeName`.
- `context`: this run: `event`, `payload`, and when an image is flowing
  through, `imageWidth` / `imageHeight`. That is the area being drawn into (a
  split cell, say), in scene pixels and already turned with the frame, so an
  app never reads `app.frame.rotate` to size anything. An app that returns an
  image also gets `targetWidth` / `targetHeight`, the size that image will be
  drawn at (an image node's box), and `targetFit`, the consumer's placement:
  ask a picture source for that size, else the canvas's (the gallery app
  does), never for `app.frame`'s.
- `frameos`: everything the app can do: fetch (`fetchJson`, `fetchText`,
  `httpRequest`, `fetchImage`), make images (JSX; `svg` only for markup
  fetched or read from an asset, never markup the app builds), log (`log`,
  `error`), keep values (`setState`, `remember`, `recall`), read the account's
  keys (`getSetting`, only for namespaces the app's `config.json` lists under
  `settings`), set the next sleep (`setNextSleep`, this render only), and
  read and write frame assets and streams. The exact signatures are in the
  [JS API reference](#js-api-reference).
- `Date` reads local time in the frame's time zone. There are no `format`,
  `now` or `parseTs` here: those belong to code nodes.

**Service keys.** The owner's API keys (OpenAI, Unsplash, Home Assistant and
the like) are typed once, in the settings. A field takes one with
`settingsKey`: while the field is empty, the app reads the key in its place,
and a value typed into the field wins, so one scene can have a key of its own.

```json
{ "name": "apiKey", "label": "API key", "type": "string", "secret": true, "value": "", "settingsKey": "openAI.apiKey" }
```

- The app reads `app.config.apiKey` as any field, `""` when there is no key,
  and puts it in the request itself, to that service alone:
  ``headers: { Authorization: `Bearer ${app.config.apiKey}` }``. Never draw
  it, log it or save it in state.
  In a scene that is one app the field may be one of the scene's, read as
  `app.state.apiKey`. In a scene of nodes it goes on the app's field.
- The keys: `openAI.apiKey`, `unsplash.accessKey`, `homeAssistant.url`,
  `homeAssistant.accessToken`, `immich.url`, `immich.apiKey`,
  `github.api_key`, `frameOS.apiKey`.
- Its group goes in the app's `config.json`, `"settings": ["openAI"]`: that
  list is what the owner is asked to allow, and without it the field stays
  empty. The scene editor adds it on save.
- **Any other service** has a key of the owner's own: name it
  `service.key`, `"settingsKey": "todoist.token"` with `"settings": ["todoist"]`
  (letters, digits and `_`, a letter first). The owner saves it once under that
  name, in Settings, "Service keys", or types it into the field.
- Mark a key `"secret": true`.
- FrameOS 2026.12.8 and later; before, the field stays empty.
  `frameos.getSetting("openAI", "apiKey")` reads the same key on every frame.

**Where an app keeps its values.** Three places, the same on every device:

| the value | goes in | lasts |
|---|---|---|
| what the rest of the scene should see: a position a button changes, a photo's metadata | `frameos.setState(key, value)`, read back as `app.state[key]` | the scene's state: every node reads it, state nodes see changes, a declared field can persist and show in the frame's controls |
| the app's own, needed on the next render: a fetched list, a position | `frameos.remember(key, value)`, read back with `frameos.recall(key)` | until the scene unloads, private to the node; JSON, at most 512 KB per node on an ESP32; `remember` answers `false` when it does not fit, and `null` forgets |
| scratch for this render: lookup tables built when the module loads, intermediate results | module-level variables | one render |

An ESP32 starts every render with a fresh module, so a counter in a module
variable shows the first photo forever. A Pi keeps its modules longer, but an
app must not count on it. The editor's preview runs as an ESP32 when its memory
limit is set to an ESP32 board or it previews an ESP32 frame, and as a Pi
otherwise, so an app can be tried both ways. An animation works out each frame
from the clock (`Date.now()`), not from the frame before.

**One interpreter a scene.** A scene's JS apps run in one interpreter, with
its code nodes. Each app's module scope is its own (its imports, its
module-level variables; two nodes of the same app are two modules), but
`globalThis` and the built-ins belong to the scene: never keep a value on
`globalThis` or change a built-in (`Array.prototype`, `JSON`, `Date`), or
another app in the scene or a code node sees it. FrameOS 2026.11.12 and
later; before, each app had an interpreter of its own.

**Errors.** Throw. An error thrown from `get()` fails the node: it is logged
with its source line, an image field gets the message painted, and the next
render tries again. `frameos.fetchImage` never throws; it answers
`{ image: null, error }`, and the app throws with a message of its own.

**Photos.** `frameos.fetchImage(url, { headers, saveAsset })` downloads and
decodes natively, and the bytes never enter the JS heap. Return its `image`.
Use it for every photo, and `httpRequest` only for the JSON around it.
What draws the image places it (`render/image`'s `placement`); with
`{ fit: "cover" | "contain" | "stretch" | "center" }` the app places it itself in the
canvas it is drawn on, whatever draws it. A caption over that photo is
`frameos.draw(photo.image, <div className="w-full h-full flex flex-col justify-end"><div className="bg-black/60 text-white p-3">{caption}</div></div>)`
before the app returns `photo.image`: a UI laid out over the photo and drawn
where the photo is, no second canvas. Big letters straight on the photo get
a line around them instead of a band:
`<div className="text-white text-6xl text-center stroke-2 stroke-black">`.
A photo beside other content (a page, a list, a caption under it) is the
same with a `box`, the rectangle of the canvas the photo goes in, in the
app's pixels: `frameos.fetchImage(url, { fit: "cover", box: [x, y, width, height] })`
answers the canvas with the photo there, the UI drawn over it with
`frameos.draw` leaves that rectangle bare, and the app returns the image;
when `image` is null the app returns the UI alone.
Its image lasts one render. A JSX UI that shows a photo across renders
(a tap, a hover, its interval) keeps it instead:
`frameos.fetchImage(url, { keep: true, width, height })` decodes it at that
size and the ref stays valid until `frameos.releaseImage(ref)` or the
interpreter goes (8 at most, or up to 48 thumbnails with no more pixels
than eight 480x480 photos). Hold the ref in a module variable and fetch
again when it is gone: an ESP32 short of memory drops the interpreter, and
the picture with it, and a new kept picture that needs the room takes an
older one's (`frameos.hasImage(ref)` says whether one is still kept). `frameos.loadAssetImage(path, { keep: true, width,
height })` does the same for a file in the assets folder.
A view that moves over a photo (a slow zoom, a pan) is no `<img>` moved
about: keep the photo whole, a little larger than the canvas,
`frameos.loadAssetImage(path, { keep: true, whole: true, width, height })`,
and each render return
`frameos.placeImage(photo, { part: [x, y, width, height] })`, the part of
the photo (in its pixels) that fills the canvas, or a `box` of it. Nothing
is decoded again, and it is the frame's fast resampler: an LCD keeps its
frame rate.
A picture the app draws into itself is a canvas:
`frameos.canvas(key, width, height, color)`, drawn into with
`frameos.draw(canvas, <line .../>)` (any SVG, as JSX or markup) and shown with
`<img src={canvas}>`. A frame repaints only what was drawn, a box around each
stroke: give strokes `strokeLinecap="round"` and `strokeLinejoin="round"`,
whose box is half the width around the line (a miter join's is wider). It
lasts as long as the interpreter: when `canvas.fresh` is true, draw the
record you keep in `frameos.remember` into it again.
A scene that only draws (a photo with a caption, a clock, a grid of
pictures, a few lines of text: nothing to press) can paint its picture
instead of laying out a UI, which an ESP32 draws in about half the time
(FrameOS 2026.12.3+): `const canvas = frameos.canvas()` (no key) is the
canvas of this render with the scene's background in it, and each call draws
in a `box` of it, `[x, y, width, height]` in the app's pixels, or over all
of it without one. What is drawn into comes first, then one options object
with the same words everywhere (`box`, `fit`, `autoFit`, `color`, `opacity`).
`frameos.text(canvas, { text, box, fontSize, fontColor,
position, vAlign, padding, borderWidth })` sets text as the Text app does,
centered and made smaller until it fits unless told otherwise, with a line
around its letters (`borderWidth: 0` for none);
`frameos.clear(canvas, { color, box })` fills; `frameos.draw(canvas, <svg …/>,
{ box })` draws SVG; a photo goes in with
`frameos.fetchImage(url, { fit: "cover", box })`.
`frameos.splitBox({ box, rows, columns, gap, margin, widthRatios, heightRatios })`
answers a grid's cells, each a box. Return `canvas`. Anything pressed,
scrolled or typed into is JSX; an app that painted and then returns JSX gets
that UI drawn over its painting.
A picture made of others is painted the same way.
`frameos.picture({ width, height, color, opacity })` is a picture of this render
to draw into with the same calls (clear without a color; gone with the render
unless it is returned), `frameos.text({ text, … })` with no canvas is the
text as a picture cropped to its letters, and
`frameos.placeImage(target, picture, { fit, offsetX, offsetY, blend, box })`
places one in a picture of the app's own, or in the canvas of this render
with a null target: `fit` is
`"cover"`, `"contain"`, `"stretch"`, `"center"`, a corner or a side
(`"top-left"`, `"bottom-center"`, …) or `"tiled"`, `blend` a blend mode
(`"multiply"`, `"screen"`, `"mask"`, …). `frameos.copyImage(picture, {
rotate, opacity })` is a copy turned or made clearer, and
`frameos.fade(canvas, { opacity, box })` makes what is drawn there clearer.
A feed too long for memory (a calendar of some years) is downloaded with
`frameos.fetchStream(url, { headers })`, never `fetchText`: the body goes to
the frame's card and the app reads it with `frameos.openLines(stream, {
only })` a line at a time. The stream is the app's until
`frameos.streamClose(stream)`, so a feed fetched once is read again on later
renders.

**Video** (FrameOS 2026.11.15+, a Raspberry Pi with ffmpeg: every Buildroot
image has it; docs/video.md). `frameos.video(key, { src, loop, paused,
start, fps, fit, headers })` is the app's video called `key`, an image ref
shown with `<img src={video}>` sized by its classes (`w-full h-full`,
`flex-1`): the frame due now is drawn, decoded at the `<img>`'s size,
`object-contain` (black bars) unless the `<img>` says `object-cover` or
`object-fill` or the call says `fit`. Call it every render with the options
as they are now: a new `src` starts again (at `start` seconds), `paused`
holds the picture, `loop` plays a file from its start again and opens a
stream that ended or failed again (a camera every 10 s until it answers). `src` is a file in the assets folder (`videos/a.mp4`, as
`readAsset` takes it) or an `http(s)` or `rtsp(s)` URL (`headers` for an API
key). The scene renders again when the next frame is due and only the
video's box is drawn again, so keep a player's `get()` light: no fetch in it
(`useFetch`, `remember`). What it returns says `state` (`loading`,
`playing`, `paused`, `ended`, `error`), `time`, `duration` (null for a live
stream), `videoWidth`/`videoHeight` and `error`; on `ended` move to the next
file. `frameos.seekVideo(video, seconds)` jumps, `frameos.releaseVideo(video)`
stops it (it stops by itself with the interpreter). `frameos.videoInfo(src)`
probes a file (its duration, size, codec) and `frameos.videoFrame(src, { at,
width, height, keep, timeout })` is one frame as a picture: a thumbnail, a
camera's still (`timeout` seconds to wait for it, 15 unless given), or a very
slow movie on e-paper. On an ESP32 nothing plays: the state is `error`, the
`<img>` draws nothing, so show the `error` text there. In the preview the
browser plays it, and `videoInfo` and `videoFrame` answer `loading: true` first
and render the scene again when they know: show a word or two meanwhile.
`app.frame.video` (FrameOS 2026.12.7+) is true where it plays and false where
it does not: offer a film only where it is true, and never decide by an
error's words. A video plays its sound at the frame's volume (2026.12.7+);
`volume` (0 to 1) is its share of it and `muted: true` plays the picture
alone (a wall of cameras, a picture behind words).

**8-bit palette mode.** A picture the app works out cell by cell (a fire, a
plasma, pixel art) is returned from `get()` as `frameos.pixels(cells, palette,
{ width, height, pixelSize })` (FrameOS 2026.11.8+): `cells` a `Uint8Array` (or
`Uint8ClampedArray`) of `width` x `height` bytes, rows top to bottom, each an
index into `palette`, up to 256 `0xRRGGBB` numbers (an Array or a
`Uint32Array`), every cell a `pixelSize` square; `width` and `height` default to
the frame's size over `pixelSize`, and an index past the palette is black. It
goes straight into the panel's buffer, no canvas and no JSX, and only the cells
whose index or color changed since the last frame are written. So there are two
ways to animate. Change cells: simulate at the frame's size over `pixelSize` and
hand the same array over every frame. Or change only the palette, as 8-bit
games did: draw the picture once with ranges of colors laid out the way things
move (down a waterfall, out from where a drop lands, up a flame) and rotate each
range every frame, worked out from `Date.now()` so it keeps its pace at any
frame rate; a frame then costs a palette, and only the cycling cells are
written. The cells live as long as the interpreter: keep them in a module
variable and make them again when it is gone. On an ESP32 every bytecode counts
(~0.25 µs each): keep per-cell and per-particle loops to locals and typed arrays
(no `Math.*`, method or property lookups inside them), take random numbers from
a table rather than a call, skip rows that cannot change, read `app.config` once
per render (each read crosses into the runtime), and offer a coarser
`pixelSize` there (`app.frame.embedded`). A module's top-level code runs every
time the interpreter starts, so an app of several effects builds each one's
tables (palettes, lookup tables) when that effect first runs, not at import:
built at import, the Pixel toys' palettes were 2.2 s of the scene's start. The
Pixel toys and Color cycling samples are worked examples.

**Assets and permissions.** Asset paths are relative to the frame's assets
folder (`app.frame.assetsPath`, `/srv/assets` by default): uploaded photos,
fonts, what other scenes saved. What an app may do there is its own
config.json's `"permissions"` list:

- `"assets"`: read the assets folder (`listAssets`, `readAsset`,
  `loadAssetImage`, a stream opened with `"r"`, ...).
- `"assets-write"`: also write and delete in it (`writeAsset`,
  `appendAsset`, `deleteAsset`, `makeAssetFolder`, a stream opened with
  `"w"` or `"a"`).
- `"files"`: pictures anywhere on a Raspberry Pi, a disk mounted beside
  the assets folder or a share. `frameos.listAssets("/media/usb/photos",
  { storage: "files" })` lists a folder by its whole path and answers whole
  paths, `frameos.loadAssetImage(path, { storage: "files" })` loads one
  and `frameos.assetSize(path, { storage: "files" })` is its size in bytes
  (a file with nothing in it is no picture). No other call reads there, and
  an ESP32, whose files are all in its storages, lists nothing. A folder the owner picks (a field of type
  `path`) arrives whole: turn one inside `app.frame.assetsPath` into a
  path from there, which every frame reads, and ask the storage `"files"`
  only for the rest.
- `"shell"` belongs to built-in apps: the RTSP camera app runs ffmpeg.
- `"frame"`: `frameos.frame`, what the frame's own settings page reads and
  does (its Wi-Fi, rotation and scale, render, restart, reboot), and only
  while the owner allows the
  settings on the frame's screen. The Terminal sample is the worked example
  (docs/terminal.md).
- `"store"`: `frameos.storeAction`, installing, previewing, updating and
  removing scenes on the frame and choosing its layout, under the same
  condition. The Scene store sample is the app that has it.

Saving the scene fills a JavaScript app's list from its code, so you rarely
write it. The frame gives the app exactly that list: with neither `"assets"`
nor `"assets-write"`, its asset calls live in a folder of its own,
`scenes/<sceneId>/`; with `"assets"` alone, its writes are refused. An app
with no list asks for nothing, and a list written by hand is replaced on the
next save. config.json must be strict JSON (no comments, no trailing
commas): a file that is not is no config, the frame gives its app nothing,
and a scene that carries one is not saved or published. A scene asks for what its apps ask for, nothing more, and every
surface shows it as tags ("reads files", "writes files", "reads & writes files",
"reads all files", "runs shell commands", "changes frame settings", and
"uses OpenAI key" for each
settings namespace an app reads). Installing a scene is the approval of its
tags, and an update says which ones it adds, so ask for what the app needs
and no more.
`fetchImage({ saveAsset })` is the frame caching a download, not the app
using the folder: it needs no permission. (Frames before FrameOS 2026.10.16
ignore the lists.)

**Files and text.** `writeAsset(path, data)` and `appendAsset` take base64;
with `{ text: true }` they write the string itself as UTF-8, so text needs no
encoding: `frameos.writeAsset("notes/today.md", text, { text: true })`, and
`readAsset(path, { text: true })` reads it back. `deleteAsset` deletes a file,
or a folder once it is empty (false while anything is in it; never
recursive). For bytes, `btoa` / `atob` and a UTF-8 `TextEncoder` /
`TextDecoder` are there as on the web.

**Local network.** On a cloud-managed frame, scenes reach addresses on the
frame's own network (a Home Assistant at `homeassistant.local`, a NAS,
anything at `192.168.x.x`) only while its local network access is on. That is
a frame setting the owner turns on, not something an app or a scene asks for.
With it off, such a request fails with "Local network access is off for this
frame". A scene that needs a local service says so in its description, so the
owner knows to turn it on. Standalone and self-hosted frames are not limited.

**Big responses.** A response body becomes a JS string. When the app needs
only what follows some marker in a large page, pass
`httpRequest(url, { find: "marker", findLength: 400 })`: the body stays native
and the answer is `{ status, found }`, the text at each occurrence.
Every answer has the response's `headers`, names in lower case: a request
with `headers: { Range: "bytes=0-65535" }` learns the file's whole size from
`headers["content-range"]` (`bytes 0-65535/8388608`).

**Newer than some frames.** `frameos.remember` / `recall`, `httpRequest`'s
`find`, `fetchImage`'s `exif`, `app.frame.embedded` / `debug`, and a throw
painting its message all need FrameOS 2026.10.13; a frame on an older release
lacks them. A scene meant for such frames keeps to the rest. `httpRequest`'s
`headers`, `{ text: true }` writes, deleting a folder, and `btoa` / `atob` /
`TextEncoder` / `TextDecoder` need FrameOS 2026.11.12.

**Code style.** Normal formatting, one statement per line, descriptive names,
short comments where the logic is not obvious. People open and edit this code
in the editor, so never minify it.

## Drawing with JSX

Anything a scene draws that it works out itself (a clock face, a grid of
dots, a chart of its own, a weather panel, a dashboard) is a JS app whose main
file is `app.tsx`: a `data` app with an `image` output whose `get()` returns
JSX, wired into `render/image`'s `image` field. The frame reads the JSX
straight into its drawing: no markup is built or parsed, nothing needs
escaping, and on an LCD only what changed is drawn again. Never build SVG
markup as a string (template literals, `join("")`, an escape helper) for
`frameos.svg()` or `render/svg`: it is slower on every render, and one stray
`&` blanks the picture. JSX needs FrameOS 2026.10.21 or later; older frames
draw nothing.

A picture made of shapes (a dial, a grid, a chart, a map, art) is an `<svg>`,
drawn as it is with the tags and rules in
[Images, SVG and text](#images-svg-and-text). Attributes take expressions,
React's names work (`strokeWidth`, `strokeLinecap`, `fillRule`, `fontSize`,
`textAnchor`, `stopColor`), and so do function components, `.map()` and
fragments:

```tsx
export function get(app, context) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const r = Math.min(W, H) * 0.42
  const now = new Date()
  const minutes = now.getMinutes()
  const hours = (now.getHours() % 12) + minutes / 60
  const hand = (turns: number, length: number, width: number) => (
    <line
      x1={W / 2}
      y1={H / 2}
      x2={W / 2 + Math.sin(turns * 2 * Math.PI) * length}
      y2={H / 2 - Math.cos(turns * 2 * Math.PI) * length}
      stroke="#111827"
      strokeWidth={width}
      strokeLinecap="round"
    />
  )
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill="#f8fafc" />
      <circle cx={W / 2} cy={H / 2} r={r} fill="none" stroke="#111827" strokeWidth={r * 0.03} />
      {Array.from({ length: 12 }, (_, i) => (
        <circle
          cx={W / 2 + Math.sin((i * Math.PI) / 6) * r * 0.85}
          cy={H / 2 - Math.cos((i * Math.PI) / 6) * r * 0.85}
          r={r * 0.03}
          fill="#111827"
        />
      ))}
      {hand(hours / 12, r * 0.5, r * 0.06)}
      {hand(minutes / 60, r * 0.75, r * 0.04)}
      <text x={W / 2} y={H / 2 + r * 0.45} fontSize={r * 0.12} textAnchor="middle" fill="#334155">
        {app.config.city}
      </text>
    </svg>
  )
}
```

Anything else is a UI laid out with Tailwind classes: text, cards, lists,
anything that wraps or lines up. Prefer it to placing text in an `<svg>` by
hand; it can hold `<svg viewBox>` icons and pictures of its own:

```tsx
export function get(app, context) {
  return (
    <div className="flex flex-col justify-between p-8 bg-slate-900 text-white">
      <div className="text-7xl font-bold">{new Date().toTimeString().slice(0, 5)}</div>
      <div className="grid grid-cols-3 gap-4">
        {(app.state.rooms ?? []).map((room) => (
          <div className="rounded-xl bg-white/10 p-4">
            <div className="text-sm uppercase text-slate-400 truncate">{room.name}</div>
            <div className="text-4xl font-semibold text-emerald-400">{room.temp}°</div>
          </div>
        ))}
      </div>
    </div>
  )
}
```

- The outer element fills the image; lengths are pixels of it (`p-2` is
  8 px), so scale with `text-[5vh]`, `w-[30vw]` and the `md:` / `lg:`
  breakpoints (image width 768 / 1024 px) or `portrait:` / `landscape:`.
- A UI reads its classes and nothing else: a `style` prop is ignored outside
  an `<svg>`, so padding, margins and font sizes set there never show. Put a
  size worked out in code in a bracket class,
  ``className={`p-[${pad}px] text-[${size}px]`}``.
- `<Scene id="other" someField="x" />` draws another scene of the frame there,
  sized by the UI (it takes the room left unless its classes say otherwise),
  its props set as that scene's state. It renders on its own
  `refreshInterval`, straight into the canvas when nothing is drawn over it, so
  a slow scene costs nothing on the renders in between and a tile that is due
  redraws alone.
  In a layout, `app.frame.sceneName` is the name of the scene it wraps.
  `<yield />` marks where a layout's content goes: a hole the content draws
  straight into, which is as fast as no layout. Keep it opaque, with nothing
  drawn over it and no scrolling box around it, or the frame has to composite
  a picture of the content instead. A split with a content panel cannot be a
  layout (see Layouts below).
- A big frame draws a .tsx app's JSX larger by itself: at render scale 2
  (automatic on a 10" 1872x1404 e-paper or a 4K screen on HDMI, or set on
  the frame) the app is told its canvas is half the size
  (`context.imageWidth`, `app.frame.width`) and what it returns is drawn
  sharp at full size. Design for the size you are told; `app.frame.scale`
  says the factor. Size a UI's text and buttons in pixels for about 480 px
  of the shorter side, smaller below that if you must, and never zoom it up
  for a bigger canvas: the frame's scale does that, and a zoom of your own
  stops the owner's setting from changing your scene. A picture that fills
  the canvas (a clock face, a poster) can size itself to it. A position from outside the app
  is in panel pixels (a pointer's `x` / `y` kept in state): divide it by
  `app.frame.scale` before drawing it. A scene can set its own
  `settings.renderScale` (1 keeps every pixel).
- Give a scene the window size it looks best at in `settings.windowSize`,
  `"WxH"` (`"480x480"` for a square music player or clock, `"480x800"` for a
  tall list, `"800x480"` for a wide dashboard): a desktop layout (Windows 98,
  macOS...) opens the scene's window at that size. It changes nothing else.
- **The desktop's look: `look`.** A desktop layout (Windows 98, macOS,
  BeOS, Classic Mac, NeXTSTEP, Commander, Tiling) gives a theme, and an
  element with `look="<role>"` takes that desktop's colors, borders and
  corners for the role in place of its own classes. With no desktop, or a
  theme without that role, it keeps its classes, so always write its own
  look as usual; an element without `look` keeps its own everywhere. Use it
  for the standard parts of a tool meant to sit in a desktop window (a file
  browser, a form, settings, a list): `look="page"` on the root, `"bar"` for
  its header, `"button"`, `"primary"` (the one that does it), `"selected"`
  (a lit toggle or tab), `"field"` on an `<input>`, `"option"` (a row that
  lights when pressed) and `"picked"` (the chosen row), `"switch"` /
  `"switchOn"` with `"knob"` / `"knobOn"`, `"muted"` (quieter text),
  `"accent"`, `"card"`, `"tile"` / `"tileLit"`, `"keyboard"` / `"key"` /
  `"keyMod"` / `"keyLit"`. Leave it off a scene with a designed look of its
  own (a clock face, a game, a photo, a dashboard's colors) and off any
  element that must keep its colors. `look` is not `role`: `role` themes
  nothing. `app.frame.theme` is the theme itself (role to classes,
  undefined with none), for an SVG's fill. The Files and Theme roles
  samples are the worked examples.
- Layout: block (stacked), `flex` / `flex-col` with `gap`, `grow`, `flex-1`,
  `justify-*`, `items-*`, `flex-wrap`; `grid grid-cols-N` with `col-span-N`;
  `absolute` with `inset-*` / `top-*` (against the parent). Sizes `w-*`,
  `h-*`, `size-*`, `max-w-*`, padding and margins (`mx-auto`).
- As in a browser, a flex item does not shrink below its content (its
  text's height in a column, its longest word in a row): a column with more
  than fits overflows at the bottom rather than squashing its items over
  each other. Give a long list `flex-1 overflow-y-auto` so it scrolls, and
  an item that should give way `min-h-0` / `min-w-0` or `overflow-hidden`
  (a `truncate` text already does). In a row, give the long text `flex-1`.
- Paint: `bg-*`, `text-*`, `border-*` from Tailwind's palette, `/50`
  opacity, `bg-[#hex]`, `bg-gradient-to-r from-* via-* to-*`, `border`,
  `rounded-*`, `opacity-*`.
- Motion (FrameOS 2026.12.7+): `translate-*`, `scale-*`, `rotate-*`
  (about the box's centre, or `origin-top-left` .. `origin-bottom-right`);
  `transition` / `transition-opacity` / `-transform` / `-colors` with
  `duration-*`, `delay-*`, `ease-*`, which ease a box into its new classes
  (a tap, a state); `animate-spin`, `-pulse`, `-ping`, `-bounce`. The
  runtime runs them by itself, no `get()` a frame, on a fast panel; on
  e-paper a transition is its end and an animation does not run, so a
  spinner there is a still mark. Prefer them to a timer or `setNextSleep`
  that calls `get()` for every frame.
- Text: `text-xs` .. `text-9xl`, `font-bold` and the other weights,
  `italic`, `underline`, `uppercase`, `text-center`, `leading-*`,
  `truncate`, `line-clamp-N`. Lines wrap at the box's width by themselves.
  `stroke-2 stroke-black` puts a 2 px black line around the letters (both
  classes, any width up to 8 and any color; FrameOS 2026.12.3+): white
  letters with it read over any photo, where a band behind the text is not
  wanted. For a caption or a headline, not for a page of text.
- `<img src={...}>` takes what `frameos.fetchImage` or
  `frameos.loadAssetImage` returned, with `object-cover` or
  `object-contain`; an `<svg viewBox>` inside a UI is an icon sized by its
  classes, drawn in the text color where it says `currentColor`.
- A QR code is `frameos.qr(text)`: `{ size, path }` (null for a text too
  long), drawn as
  `<svg viewBox={`-2 -2 ${size + 4} ${size + 4}`}><path d={path} fill="#000" /></svg>`
  on a light ground, sized by its classes. Its edges are sharp where a
  module is a whole number of the panel's pixels: give the svg a side of
  `n * (size + 4) / app.frame.scale` px, `n` the largest whole number that
  fits.
- The frame's own address as a code is
  `frameos.qrImage(null, { link: "control" })` (its control page; `"image"`
  is its picture): a picture for `<img src>`, holding the access key the
  frame takes, which the app never gets as text. `frameos.qrImage(text,
  { module, color, background })` is any text as such a picture, `module`
  panel pixels a module.
- White space works as in React: `{count} items` draws "42 items", and
  indenting children adds nothing.
- Handlers: `onClick` (a tap, by finger or mouse), `onDoubleClick`,
  `onLongPress`, `onPointerDown`, `onPointerUp`, given `{x, y, localX,
  localY, width, height, type}`: `width` / `height` are the element's
  size, so a slider is `localX / width` along at any frame size. Change what the next `get()` returns (a module variable,
  `frameos.setState`) and the frame renders again by itself. `hover:`,
  `active:` and `group-hover:` (inside a `group`) follow the pointer. Each is
  a render: on e-paper a tap answers in a refresh, so keep hover: and
  active: for LCDs. `cursor-pointer`, `cursor-text`, `cursor-move`,
  `cursor-ew-resize` and the other CSS cursor names set the mouse cursor over
  an element where a frame has a mouse (`cursor-resize` on a window frame:
  the arrows of the edge or corner under it). Where `app.frame.fast` is false, take a drag whole as
  `onSwipe` (`direction`, `startX`/`startY` to `x`/`y`) and two fingers as
  `onPinch` (`scale`, below 1 drawn together; `startX`/`startY` the point
  between them at the start, `x`/`y` at the end): one event, one refresh.
- Components are React's (FrameOS 2026.12.7+): the frame keeps the tree it
  drew, matched by `key` (else place and type), and `get()` is its root
  component. A component's own state is `useState` / `useReducer`, with
  `useMemo`, `useCallback`, `useRef`, `useEffect` and `createContext` /
  `useContext`, React's rules (the same hooks in the same order every run).
  Setting a component's state redraws that component alone, without
  `get()`: give each card of a list its own (`<Card key={id} id={id} />`
  with `const [on, setOn] = useState(false)` inside). `useEffect` runs before
  the picture is drawn, and what it sets is drawn by the same render. State
  lives with the app's interpreter, which a deep sleeper or a frame short of
  memory lets go between renders: what must last goes in `app.state`
  (`frameos.setState`) or `frameos.remember`. `memo(Card)` skips a component
  whose props are the same. `ref={r}` on an element, `r` from `useRef(null)`,
  gives `r.current` the box the layout gave it, `{x, y, width, height}` in the
  UI's pixels, before the effects run (a function ref, `ref={(box) => ...}`,
  is called with it): measure there and set state in an effect, and the same
  render draws what it set. It is a box, not an element: no methods to call.
- A `signal(v)` (FrameOS 2026.11.14+) is a value several components share:
  one that reads `x.value` is subscribed, and setting it redraws just those
  components, without running `get()`. A handler that also calls
  `frameos.setState` runs `get()`.
- Fields: `<input value={v} onChange={(e) => { v = e.target.value }} />`
  and `<textarea>`, controlled as in React (`placeholder`, `type="password"`
  or `"number"`, `onKeyDown` with `e.key`; `focus:` and `placeholder:`
  classes). A tap gives a field the keyboard: on a touch screen with none
  of its own, a US keyboard on the screen under the UI. `autoFocus={open}`
  gives it without one, as a search a button opened shows. Always pass `value`.
- Select boxes: `<select value={v} placeholder="…" onChange={(e) => { v =
  e.target.value }}><option value="a">A</option></select>`. The list opens
  above or below it, stays on the screen and scrolls; style the chosen one
  through the `<option>`'s own `className`, and use it when the choices are
  many (a few fit better as buttons on a touch screen).
- Links: `<a href="https://…">` (or `mailto:`, `tel:`) opens on a tap: a
  frame shows its QR code over the UI for a phone to scan (tap to close), the
  browser preview opens a tab. Other schemes (`javascript:`) do nothing, an
  `onClick` on the `<a>` replaces it, and in running text the whole run of
  text holding the link is its target. Style it yourself (`underline`).
- Lists longer than the screen: give the box a height (`flex-1` in a
  column, `h-*`, `max-h-*`) and `overflow-y-auto`, and a finger (or a wheel)
  scrolls it; no paging needed on an LCD. A frame's next and prev buttons
  walk what there is to press in it and turn it a page at a time, so it
  reads on a frame with buttons alone (e-paper) too. `overflow-hidden` clips.
- Not there: rounded clipping, shadows, transforms, `z-*`, momentum when a
  list is flung, text selection. `docs/jsx-ui.md` has the full list.

## Layouts

A layout is what goes around the other scenes of a frame: a status bar with the
clock, a taskbar, a border. When someone asks for a layout, or for anything that
should stay around every scene, build a layout, not a split and not a copy of
their scene with a bar added.

A layout is one scene, and it has to be exactly this: `"isLayout": true` in its
`settings`, an `event` node for `render`, one `render/image` node, and one
`app.tsx` app feeding that node's `image` that returns JSX with a `<yield />`
where the wrapped scene goes. `<yield />` is written in lower case. Anything else
is refused when it is saved.

```tsx
export function get(app) {
  const now = new Date()
  // Nothing changes until the minute does.
  frameos.setNextSleep(60 - now.getSeconds())
  return (
    <div className="flex flex-col w-full h-full bg-black text-white">
      <div className="flex items-center h-[9vh] px-[3vw] text-[4vh]" onClick={() => frameos.dispatch('sceneSwitcher')}>
        <span className="flex-1 truncate">{app.frame.sceneName}</span>
        <span>{`${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`}</span>
      </div>
      <yield />
    </div>
  )
}
```

- Give the app no fields it does not need. The scene's public `fields` are the
  layout's settings; the person sets them for each scene that wears it.
- Set `refreshInterval` to 1 and use `frameos.setNextSleep` as above: the bar
  draws once a minute, and only what is due redraws.
- Size the bar in `vh` and `vw`, so it fits every panel.
- `<yield />` must stay opaque, with nothing drawn over it and no scrolling box
  around it, or the frame has to composite a picture of the scene at a real cost.
- `app.frame.sceneName` is the name of the scene it wraps. `app.frame.wifiRssi`
  and `app.frame.batteryPercent` are undefined on a frame that cannot tell: check
  first and draw nothing then. `wifiRssi` is null on a frame that is on no
  network: draw a crossed-out signal then, not nothing.
- `app.frame.eventMap` is what the frame's keys and swipes do whatever scene
  shows (`{event, match, emit, as}` rules: a `button` rule's `match` names the
  key's `label` and its `action`, `longPress` for a hold). A layout that labels
  the keys beside the glass reads it, and keeps a default for a frame that has
  none (the preview).
- Handlers open the frame's own screens: `frameos.dispatch('sceneSwitcher')` the
  scene list, `frameos.dispatch('sceneSettings')` the settings of the scene
  showing, and `frameos.dispatch('sceneSettings', {page: 'frame'})` the frame's.
- A layout stays up around those built-in screens too. To give them the whole
  panel, start `get` with `if (app.frame.systemScene) return <yield />`.
- A scene can ask for the whole panel (its `fullScreen` field or setting, see
  Fields and state): `app.frame.fullScreen` is true then. A layout with a bar
  around one scene returns a bare `<yield />` for it:
  `if (app.frame.fullScreen) return <yield />`.
- The keyboard on the screen of a field in the wrapped scene (or the layout's
  own) is the frame's: on a small screen it takes the bottom of the panel and
  the layout is laid out above it, on a desktop of windows it floats over every
  window. To give the scene all the room it leaves while someone types, return
  a bare `<yield />` when `app.frame.typing` is true.
- A layout on its own has nothing to wrap, so its `<yield />` is an empty area in
  a render. That is correct, not a blank to fix.
- On a frame that runs scenes side by side (a Pi, an ESP32), `app.frame.scenes`
  lists its scenes (`{id, name}`, and `windowSize`, `"WxH"`, where a scene says
  the size its window should open at, `icon`, its `settings.icon`, where it
  has one: draw it as `<svg viewBox="0 0 24 24" className="w-6 h-6"><path d={icon}
  fill="currentColor" /></svg>`, `category`, its `settings.category`, a name
  such as `"Photos"`, where it has one: group a list of scenes by it, those
  without one last under Other, and `opens`, its `settings.opens`, where it
  has one) and `app.frame.sceneId` is the one wrapped.
  There a layout's `<Scene id={...} />` (no other props: with props it is a copy
  they set, as anywhere) is that scene itself, running in its own rectangle
  beside the wrapped one, so a layout can be a desktop of windows or tiles. Keep
  the scene with the focus in `<yield />`, bring another forward with
  `frameos.dispatch('setCurrentScene', {sceneId})`, and keep which are open in
  `frameos.setState`. The frame's settings and scene list come forward
  the same way, as `app.frame.sceneId` `system/sceneSettings` (the frame's page)
  / `system/sceneSettings#<scene id>` (that scene's settings, one a scene) /
  `system/sceneSwitcher` (`app.frame.systemScene` true): give
  them a window too, and close it when the
  focus leaves one without your layout moving it (it went back by itself).
  Anything with a handler drawn over a `<Scene>` takes the pointer there, and a
  press it took keeps its tap. A handler on the `<Scene>` itself
  (`<Scene id={id} onPointerDown={() => focus(id)} />`) is the layout's, not a
  prop (it makes no copy): it runs when a press reaches that scene, which has the
  press all the same, so one press both works the scene and gives it the focus. A menu drawn over a box that closes it on a press
  needs an `onPointerDown` of its own (an empty one will do), or the box takes
  the press. Where `app.frame.scenes` is undefined (an ESP32, an editor's
  preview), draw the one scene.
- A layout is in no scene list and is never shown by itself. It goes on a scene
  under that scene's picture, or for all of them in the frame's Settings under
  Layouts. Tell the person that once it is built.

## Images, SVG and text

An `<svg>` from JSX, `render/svg` and `frameos.svg()` all use a strict
renderer. Any tag outside this list fails the whole drawing ("Failed to render
SVG"; in a JS app, "No image provided"): `svg` (with a `viewBox`), `g`,
`path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `text` /
`tspan`, `linearGradient`, `radialGradient`, `defs` (for gradients only),
`title`, `desc`. Not supported: `use`, `image`, `filter`, `mask`, `clipPath`,
`pattern`, `style`, `foreignObject`, `symbol`, `marker`.

- Gradients always have `gradientUnits="userSpaceOnUse"` (the SVG default
  fails the drawing), coordinates in viewBox units, and `<stop>` children
  with an `offset` from 0 to 1, a hex `stopColor` and an optional
  `stopOpacity`. Fills only: a stroke cannot use a gradient. For a
  full-screen gradient, `render/gradient` is simpler.

  ```tsx
  <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
    <linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={H}>
      <stop offset="0" stopColor="#0f172a" />
      <stop offset="1" stopColor="#1e3a5f" />
    </linearGradient>
    <radialGradient id="glow" gradientUnits="userSpaceOnUse" cx={W / 2} cy={H * 0.2} r={H * 0.6}>
      <stop offset="0" stopColor="#ffe08a" stopOpacity="0.8" />
      <stop offset="1" stopColor="#ffe08a" stopOpacity="0" />
    </radialGradient>
    <rect width={W} height={H} fill="url(#bg)" />
    <rect width={W} height={H} fill="url(#glow)" />
  </svg>
  ```
- Text in JSX is drawn as written: `{name}` needs no escaping. Markup is
  XML: an SVG string that came from elsewhere (`render/svg`,
  `frameos.svg()`) fails whole on a single raw `&`.
- `<text>` is drawn as glyph outlines, so fill, stroke, gradients, opacity and
  transforms work on it. Supported: `x`, `y`, `dx` / `dy` (the first value),
  `fontFamily`, `fontSize`, `fontWeight`, `fontStyle`, `textAnchor`,
  `dominantBaseline` (`font-family` and so on in markup), and `<tspan>`
  children. Not supported: wrapping, `textPath`, `textLength`,
  `letterSpacing`, per-glyph positions. One line per `text` or
  `tspan`: break lines yourself, or set the text in a UI, which wraps it.
  Emoji draw in colour (as pictures: no fill or stroke on them) where the
  frame has the emoji font, in a UI's text and `render/text` too; without it
  they draw nothing (a gap), so never let an emoji carry meaning a
  word should.
- `render/text` wraps text and takes caret styling with
  `richText: "basic-caret"`: `^(16)` size, `^(#FF00FF)` color,
  `^(PTSans-Bold.ttf)` font, `^(underline)`, combined as `^(16,#FF0000)`,
  `^(reset)` to reset. Use it for a paragraph over a picture another app drew.
- Fonts: `Ubuntu-*`, `PTSans-*`, `FiraGO-*`, `CormorantGaramond-*`,
  `LiberationSans-*`, `LiberationSerif-*`, `LiberationMono-*`,
  `CascadiaMono`, `ComicRelief`, `Galindo-Regular`, `Peralta-Regular` (all
  `.ttf`), plus the fonts people upload. A `fontFamily` matches them
  loosely ("PT Sans" finds `PTSans-Regular.ttf`); an unknown one falls back to
  the default face. On an ESP32 the fonts are the ones on its SD card, read
  a page at a time, so naming several costs it little; a board without a
  card has only the built-in Ubuntu face.

## Layout and color

- The same scene is installed on 800×480, 480×800, 1200×825 and 1600×1200
  panels. Work out every coordinate, size and font size from the canvas
  (`context.imageWidth` / `imageHeight` in a JS app and in a code node: the
  area being drawn into, already turned with the frame, a cell's when drawing
  into a cell), for example `unit = Math.min(W, H) / 100`, and return
  ``<svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>`` with those
  numbers. Never hard-code 800×600, and never add width or height fields
  "just in case".
- Branch on orientation: when `H > W`, stack columns vertically.
- Keep a margin of about 4% of the shorter side, and never draw past the
  edge. A UI wraps and truncates text by itself (`truncate`,
  `line-clamp-N`); inside an `<svg>`, estimate a line's characters as
  `width / (fontSize * 0.55)`, wrap and truncate with an ellipsis yourself,
  and shrink a headline that does not fit. In a UI, text that must fit a box
  whatever its length is measured first (FrameOS 2026.12.3+):
  `frameos.measure(<div className={`text-[${size}px]`}>{text}</div>, { width }).height`
  is how tall that block comes out `width` px wide, so make `size` smaller
  until it fits. An 800×480 panel reads well at 24–48 px body text, 1600×1200 at
  40–80 px.
- Frames are color e-ink (a Spectra 6 panel dithers to black, white, red,
  yellow, green and blue), black-and-white e-ink, or HDMI and LCD panels.
  Unless asked for monochrome, design with color, but calmly: soft gradients
  of two related tones, deep or muted colors (navy, teal, forest, plum,
  terracotta, ochre, charcoal, warm off-white), and one accent color for the
  key figure. Never put pure primaries side by side or use them as large
  fills. Keep text-to-background contrast high so it survives dithering.
- Color e-paper (`app.frame.paper` with `app.frame.color` not false) is a color
  panel. A shade that is no ink prints as dots of ink, which read as that shade
  from where a frame is looked at, but not in a small letter or a thin line. So
  there are two kinds of scene:
  - a picture with a few big words (the weather, a clock, a poster) fills the
    panel with color, as on a screen: a sky, a ground, shapes with fills,
    gradients, its words white on the dark or deep parts. Black words and an
    outline drawing on an empty white page are the look for a panel without
    color, never for this one.
  - a page of small text or thin lines (an agenda, a list, a table) is white,
    every word and line in black or a solid ink (`#ff0000`, `#0000ff`,
    `#008000`), no grey captions.

  Any hue will do for a ground, by what the scene shows; only a dark blue wants
  no red in it (`#00124e`, not `#2c3f86`, which gets red speckle).

## Round panels

Some panels are round: a square canvas (480×480, 466×466) of which only the
circle inside shows and takes touches (the HyperPixel 2.1" Round, the
Waveshare 1.75" AMOLED). `context.round` is `true` when the app draws such a
panel's whole canvas (it is `false` in a window, a split's cell or a layout's
hole, which are rooms of their own), and `app.frame.round` says the panel is
round. On every other panel, change nothing: a scene that supports round
panels looks exactly as before on a rectangle.

- Keep text, numbers and buttons inside the circle, about 12 px in from the
  rim (the bezel covers the edge, and a finger misses it there). The circle's
  centre is `(W / 2, H / 2)` and its radius `Math.min(W, H) / 2`. A row of
  text `y` px from the centre may be `2 * Math.sqrt(r * r - y * y)` wide.
- A block of UI (a form, a grid, a list) goes in the square inside the
  circle: `side = Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)`, at
  `((W - side) / 2, (H - side) / 2)`. Put the title in the arc above it and
  one or two buttons in the arc below, each as wide as its chord.
- Better still, use the circle: centre the main figure, put a ring of values
  or a progress arc along the rim, lay labels around a dial instead of in
  rows, and let a list's rows near the middle be larger than those near the
  top and bottom edges. A picture or a background colour may fill the whole
  square: the corners are drawn, just never seen.
- A UI that scrolls on a round panel gets its scroll bar along the rim by
  itself.
- Say the scene works there: code that reads `context.round` or
  `app.frame.round` is tagged "Round screen" in the store; a scene without
  code sets `settings.round: true` (see [A scene](#a-scene)).

```tsx
export function get(app, context) {
  const W = context.imageWidth, H = context.imageHeight
  const round = context.round === true
  const side = round ? Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2) : 0
  const ui = <div className="flex flex-col gap-2 p-4">…</div>
  if (!round) return ui
  return (
    <div className={`relative w-[${W}px] h-[${H}px]`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>{ui}</div>
    </div>
  )
}
```

## Rounded corners

Some glass cuts its corners off: a rectangle with rounded corners (the
ESP-Mosaico's 480×480 AMOLED, the CrowPanel 2.01" watch's 240×296, the
Waveshare 2.06" watch's 410×502).
`context.cornerRadius` is how round they are, in the app's pixels, when the
app draws the panel's whole canvas, or a window, a split's cell or a layout's
hole that reaches one of the glass's corners (a scene under a layout's top
bar reaches the bottom two; it cannot tell which, so it keeps clear of all
four). It is 0 in a room that reaches none, on square glass and on a round
panel, which has [its own rules](#round-panels); `app.frame.cornerRadius` is
the panel's. With
`r` that radius, keep text, numbers and buttons out of the corners, and only
there:

- A bar along the top or bottom edge (a header, a footer or a tab bar with a
  background of its own) keeps its background to the edges and pads its ends
  by `Math.ceil(r * 0.6)`, which clears the corners for anything more than a
  few pixels in from the edge.
- Anything else at a corner (a line of words on the page, a badge, a board, a
  card) sits `Math.ceil(r * 0.35)` in from both edges. A header with no bar
  behind it moves down and in by that much, which on a small panel costs less
  width than a bar's ends.
- The rest may run to the edges, and a picture or a background colour may fill
  the whole canvas: the corners are drawn, just never seen. On square glass
  `r` is 0 and nothing moves.
- The frame's own keyboard, a list's scroll bar and the Text app keep clear of
  the corners by themselves.

```tsx
export function get(app, context) {
  const r = context.cornerRadius || 0
  const ends = Math.max(16, Math.ceil(r * 0.6))
  return (
    <div className="flex flex-col w-full h-full bg-slate-900 text-white">
      <div className={`flex items-center justify-between py-2 bg-slate-800 px-[${ends}px]`}>…</div>
      <div className="flex-1 p-4">…</div>
    </div>
  )
}
```

## Small frames

The scene that runs on a Raspberry Pi with hundreds of MB also gets installed
on an ESP32, where a few MB hold the canvas, the JS heap (at most 8 MB per
scene), the fonts and the network. Write every code node and JS app for that
device. What counts is what stays alive and how much a render allocates, not
terse code:

- Parsed objects cost 10–20× their JSON text; strings cost about 1×. Never
  embed big object or array literals (GeoJSON, coordinate lists, lookup
  tables): ship such data as compact strings, SVG path `d` strings or
  delimited text split when needed.
- Keep only what you draw. Take the fields you need out of a fetched payload
  at once, cut lists to what fits on screen before mapping over them, ask an
  API for fewer rows and fields when it allows, and never keep whole responses
  in module variables, `remember` or state.
- Build a drawing as JSX, with `.map()` over the data, never as a string.
  Keep it small: round coordinates to one decimal, thin polylines to what the
  pixels can show, scale a shape with one
  `<g transform={`translate(${x} ${y}) scale(${s})`}>`, and stay in the
  hundreds of elements, not thousands.
- A scene that renders every second or faster sets up its buffers in `init()`
  and updates them in place: flat arrays of numbers, fixed-size pools, no new
  objects, closures or big strings per frame beyond the JSX it returns, no
  fetch or `JSON.parse` while rendering, and a hard cap on particle counts.
  `memo(Component)` hands back the part of the drawing that did not change. Those buffers are rebuilt on
  every render on an ESP32, so positions come from the clock.
- The runtime stops a script after 20 seconds of JavaScript on an ESP32 (30
  on a Pi), and a render or an event after 90 seconds in all (120 on a Pi, 60
  in the preview), HTTP included.

## Moving the frame

A few frames have an accelerometer (the reTerminal Sticky, the Waveshare
1.75" and 2.06" AMOLEDs). `frameos.accelerometer()` answers which way down is, in g along
the picture's axes as it shows (x right, y down, z out of the glass): upright
`{x: 0, y: 1, z: 0}`, face up on a table `{x: 0, y: 0, z: -1}`, plus whatever
shaking adds. It is `null` everywhere else, and `app.frame.accelerometer` says
whether there is one without reading it.

- For a gesture, listen for an event rather than reading: `tilt` (tipped to a
  side and held: `direction` is the side that went down), `flick` (tipped and
  straight back, a page turn), `shake` and `orientation` (`position`:
  `upright`, `turnedLeft`, `turnedRight`, `upsideDown`, `faceUp`,
  `faceDown`). A JS app lists them in its config.json `events`.
- Read `frameos.accelerometer()` every frame of an animation (sand, a marble,
  a spirit level), only where `app.frame.fast` is true; on e-paper move in
  steps on `tilt` events instead, one picture a gesture.
- Always offer another way to play where it is `null`: a swipe, the keys, the
  buttons, a tap. Say so in a line on the screen if the scene is about
  tilting.
- A scene that does either is tagged "Accelerometer" in the store.

## The air at the frame

A few frames have a temperature and humidity sensor (the reTerminal Sticky and
E-series, the XIAO EE03). `frameos.climate()` answers
`{ temperature: 21.4, humidity: 46 }`, always degrees Celsius and percent of
relative humidity, or `null`. `app.frame.climate` says whether there is a
sensor.

- Check `app.frame.climate === true` before calling it. Where it is not, show
  made-up numbers and say so on the screen ("No sensor: a demo"); where it is
  and the answer is `null`, the sensor did not answer: say that instead.
- The frame's electronics warm its case. Give the scene a public `float` field
  ("Temperature correction (°C)", 0) and pass it on: `frameos.climate(-2)`
  reads two degrees lower, the humidity corrected to match.
- Read it once a render. The air changes slowly: a `refreshInterval` of 300 is
  plenty for a scene that is not also a clock.
- This is the room the frame is in, not the weather: for that, fetch a
  forecast. Say on the screen which is which: "Inside, this frame's sensor",
  and "Outside" with the place for weather from the network.
- A scene that calls it is tagged "Climate sensor" in the store.

## Sounds and reminders

Many ESP32 frames have a buzzer (the reTerminal E-series and Sticky) or a
speaker that plays its notes (the Waveshare PhotoPainter). `frameos.tone()`
sounds it: the frame's chime with no arguments, `frameos.tone(880, 300)` one
note, `frameos.tone([[2093, 120], [0, 60], [3136, 240]])` up to 16 notes (0 Hz
a rest). It answers `false` where nothing plays it (a Raspberry Pi before
2026.12.7, or one with no sound output), and `app.frame.tone` says so
without sounding anything. It is new: check
`typeof frameos.tone === 'function'` first, and draw the reminder anyway.

- A reminder is a time the scene wakes for and a sound at that render: work
  out the next due time, `frameos.setNextSleep(seconds until it)` (no more
  than the scene's own interval), and in the render that finds it due, sound
  once and remember that it rang (`frameos.setState`). A scene renders again
  on every tap, so a tone in every render is noise.
- Sound for something the person asked to be told about (a time they set, a
  timer they started), never to draw attention to a scene by itself.
- A frame that sleeps between pictures wakes on the time it was given and
  plays the tone to its end before it sleeps again; one rendered on its
  control plane gets the tone with its picture.
- Every sound plays at the frame's volume and none while it is muted: a
  scene never sets those (`app.frame.sound` reads them). A Raspberry Pi
  with a speaker and the browser's preview (FrameOS 2026.12.7+) also play a
  sound with no picture:
  `frameos.audio(key, { src, loop, paused, start, volume, muted, headers })`,
  a file in the assets or an `http(s)` stream (an internet radio, a
  podcast), called every render like `frameos.video`; it says `state`,
  `time`, `duration` and `audible`, plays on while another scene shows
  (`background: false` pauses it) and stops with
  `frameos.releaseVideo(sound)`. Ask `app.frame.sound?.media` (where media
  plays, "" where nowhere) before offering it. In the preview the page
  plays it, and the sound's `note` says what it cannot do there (wait for
  a click on the page, play without its bars): show it.

## Events

An `event` node starts a flow when its event happens; a `dispatch` node sends
one. A scene listens for the events in the table below with an `event` node
whose `keyword` is the event's name, and its flow reads the event's payload as
`context.payload` (in a JS app, `context.payload` too). A scene can also send
and listen for events of its own: any other name is a custom event, declared
in the scene's `customEvents` as `{ name }` (at most 63 characters). A
schedule or the cloud may send one only when its declaration lists them in
`origins`: `{ "name": "nextPage", "origins": ["schedule"] }`.

The frame's voice key can name a custom event too: give it a `description`
(what it does, in a few words) and `aliases` (other ways to say it), and what
is said goes to it with `{ text, at }` as its payload. One custom event may be
`"voice": "fallback"`: what was said goes there when nothing on the screen
matches (a memo scene saves it); `"voice": "never"` keeps one away from voice.
An element with an `onClick` and no text of its own (an icon, a checkbox)
says what it does with `title` (or `aria-label`): `<div title="Delete"
onClick={...}>`. That is what the voice key reads to press it ("delete the
milk one" finds the bin on the milk's row).

A scene with pages or a set of pictures listens for `back` and `forward`
rather than a custom event or a swipe of its own: a touch screen's swipe in
from the left or the right edge is one of them on every frame (as a phone's
back gesture), and a key may be bound to them. They never change the scene.

<!-- BEGIN GENERATED: events -->
| event | an `event` node hears it | a `dispatch` node sends it | `context.payload` | where | what |
|---|---|---|---|---|---|
| `init` | yes |  |  | all | Once per scene, when it is first loaded and its apps are ready — before its first open and render. |
| `render` | yes | yes |  | all | Render the scene. |
| `open` | yes |  | `sceneId` scene | all | Every time the scene becomes the frame's current scene: at boot, and whenever the frame switches to it, including switching back. |
| `close` | yes |  |  | all | When the frame switches away from the scene to another one. |
| `keyDown` | yes |  | `code` string, `key` string, `repeat` boolean, `shift` boolean, `ctrl` boolean, `alt` boolean, `meta` boolean, `linuxCode`? integer | all | When a key is pressed on a keyboard (or held: `repeat`). |
| `keyUp` | yes |  | `code` string, `key` string, `shift` boolean, `ctrl` boolean, `alt` boolean, `meta` boolean, `linuxCode`? integer | all | When a key is released on a keyboard |
| `textInput` | yes |  | `text` string | all | Text a key press produced under the frame's keyboard layout, one event per printable key (Ctrl/Alt/Meta chords produce none). |
| `pointerMove` | yes |  | `x` integer, `y` integer, `pointerId` integer, `pointerType` string, `buttons` integer, `points`? json, `atMs`? integer | all | When a pointer (a finger, a mouse, a pen) moves. |
| `pointerDown` | yes |  | `x` integer, `y` integer, `button` integer, `buttons` integer, `pointerId` integer, `pointerType` string, `shift`? boolean, `ctrl`? boolean, `alt`? boolean, `meta`? boolean, `atMs`? integer | all | When a pointer button is pressed or a finger touches the panel. |
| `pointerUp` | yes |  | `x` integer, `y` integer, `button` integer, `buttons` integer, `pointerId` integer, `pointerType` string, `atMs`? integer | all | When a pointer button is released or a finger lifts |
| `pointerCancel` | yes |  | `x` integer, `y` integer, `pointerId` integer, `pointerType` string | all | When a pointer that was down is lost without a release: the queue overflowed, the device went away. |
| `mouseMove` | yes |  | `x` integer, `y` integer | all | When a mouse moves. |
| `mouseDown` | yes |  | `button` integer | all | When a mouse button is pressed. |
| `mouseUp` | yes |  | `button` integer | all | When a mouse button is released. |
| `tap` | yes |  | `x` integer, `y` integer, `pointerId` integer, `pointerType` string, `shift`? boolean, `ctrl`? boolean, `alt`? boolean, `meta`? boolean | all | A press and release in one place, within `gestures.tapMs`. |
| `doubleTap` | yes |  | `x` integer, `y` integer, `pointerId` integer, `pointerType` string | all | A second `tap` in the same place within `gestures.doubleTapMs` of the first. |
| `longPress` | yes |  | `x` integer, `y` integer, `durationMs` integer, `pointerId` integer, `pointerType` string | all | A pointer held in one place for `gestures.longPressMs`. |
| `swipe` | yes |  | `direction` string, `x` integer, `y` integer, `startX` integer, `startY` integer, `pointerId` integer, `pointerType` string | all | A press and a release at least `gestures.swipeMinPx` apart, in one of four directions. |
| `pinch` | yes |  | `scale` float, `x` integer, `y` integer, `startX` integer, `startY` integer, `pointerId` integer, `pointerType` string | all | Two fingers (or pens) down together that moved, when the first of them lifts: `scale` is how far apart they are then over how far apart they were when the second went down (above 1 spread out, below 1 drawn together), `startX` / `startY` the point between them then and `x` / `y` the point between them now. |
| `edgeSwipe` | yes |  | `edge` string, `direction` string, `x` integer, `y` integer, `startX` integer, `startY` integer, `pointerId` integer, `pointerType` string | all | A finger or a pen that went down within `gestures.edgePx` of an edge of the screen and moved quickly away from it, as on a phone: at least `gestures.edgeSwipePercent` of the screen across that edge (and `gestures.swipeMinPx`) within `gestures.edgeSwipeMs` of going down. |
| `wheel` | yes |  | `deltaX` float, `deltaY` float, `x` integer, `y` integer | all | When a mouse wheel is scrolled. |
| `tilt` | yes |  | `direction` string, `x` float, `y` float | ESP32, preview | The frame tipped toward one side of its picture and stayed tipped (docs/accelerometer.md): `direction` is the side that went down, `x` and `y` how far it leans then, in g along the picture's axes (x to its right, y to its bottom). |
| `flick` | yes |  | `direction` string, `x` float, `y` float | ESP32, preview | The frame tipped toward one side of its picture past `motion.tiltG` and straight back within `motion.tiltHoldMs`: a flick of the wrist, as one turns a page (docs/accelerometer.md). |
| `shake` | yes |  | `strength` float | ESP32, preview | The frame was shaken: `motion.shakeCount` jolts of more than `motion.shakeG` away from gravity within `motion.shakeMs` (docs/accelerometer.md). |
| `orientation` | yes |  | `position` string, `rotate`? integer | ESP32, preview | The frame came to rest in another position (docs/accelerometer.md): standing on one of its sides or lying flat, for `motion.restMs`. |
| `turnOn` | yes | yes |  | all | Turn the screen on |
| `turnOff` | yes | yes |  | all | Turn the screen off |
| `toggleScreen` |  | yes |  | all | Turn the screen off when it is on, and on when it is off. |
| `gpio` | yes |  | `pin` integer, `label` string, `role` string, `action` string, `durationMs`? integer, `wake`? boolean, `claimed`? boolean, `atMs`? integer, `level`? integer | all | A GPIO button going `down` or `up`, the moment it happens. |
| `button` | yes |  | `pin` integer, `label` string, `role` string, `action` string, `durationMs`? integer, `wake`? boolean, `atMs`? integer | all | A GPIO button pressed: a `press`, a `doublePress`, a `triplePress` or a `longPress`, one event per press. |
| `setSceneState` |  | yes | `state`? json, `render`? boolean | all | Set the scene's public state. |
| `setCurrentScene` |  | yes | `sceneId`? scene, `direction`? string, `state`? json | all | Switch the frame to another scene: the one `sceneId` names, or with `direction` the `next` / `prev` one in the frame's scene list (the control plane's order, wrapping around; one of the two is required). |
| `sceneSwitcher` |  | yes | `swap`? boolean, `stay`? boolean, `home`? boolean | all | Show the scene switcher (`scenes.switcher`, docs/scene-switcher.md): every scene on the frame as a tile with its title, in the frame's scene list order, to tap or to pick with the buttons. |
| `sceneSettings` |  | yes | `page`? string | all | Show the scene's settings (`scenes.settings`, docs/scene-settings.md): the public fields of the scene showing, as a form to change and save. |
| `back` | yes |  |  | all | Go back, as a phone's back gesture does: what that is is the scene's (the photo or the page before; the scene switcher moves its highlight a screenful back, the scene settings close unsaved), and a scene that does not listen for it stays as it is. |
| `forward` | yes |  |  | all | Go forward, the other way from `back`: the next photo or page (the scene switcher moves its highlight a screenful on). |
| `uiAction` |  | yes | `target` string, `do`? string, `text`? string, `submit`? boolean, `by`? float | all | Do to an element of a JSX UI what a person would, by its place in the tree instead of a position: press it (`tap`), type `text` into a field (`type`: the field gets the focus, the text goes in as the on-screen keyboard would put it, at the end, and with `submit` the field's Enter follows; `set` replaces what the field says), or scroll a box that scrolls by `by` of its height (`scroll`). |
| `screenLock` |  | yes | `keys`? json, `scene`? scene, `icons`? string | all | Lock the screen when it is unlocked, and unlock it when it is locked. |
<!-- END GENERATED: events -->

## JS API reference

What a JS app sees, exactly as the editor's type checker declares it. Code
nodes see none of this (see [Code nodes](#code-nodes)).

<!-- BEGIN GENERATED: js-api -->
```ts
type FrameOSJson = null | boolean | number | string | FrameOSJson[] | { [key: string]: FrameOSJson };

interface FrameOSAppConfig {
  [key: string]: any;
}

interface FrameOSImageSpec {
  width?: number;
  height?: number;
  color?: string;
  opacity?: number;
  svg?: string;
  dataUrl?: string;
  base64?: string;
  [key: string]: any;
}

interface FrameOSImageRef {
  __frameosType: "imageRef";
  id: number;
  width: number;
  height: number;
}
/** What frameos.text draws: the text and how it is set. */
interface FrameOSTextOptions {
  text: string;
  box?: [number, number, number, number];
  /** "center" (the default), "left" or "right". */
  position?: string;
  /** "middle" (the default), "top" or "bottom". */
  vAlign?: string;
  fontSize?: number;
  fontColor?: string;
  /** A font file's name in the frame's assets; the frame's own font without one. */
  font?: string;
  padding?: number;
  borderColor?: string;
  borderWidth?: number;
  offsetX?: number;
  offsetY?: number;
  overflow?: "fit-bounds" | "visible";
  richText?: "disabled" | "basic-caret";
}
/** What frameos.canvas returns: an image ref an img's src takes, that frameos.draw and frameos.clear draw into. */
interface FrameOSCanvasRef extends FrameOSImageRef {
  canvas: string;
  version: number;
  fresh: boolean;
}
/**
 * What frameos.video returns: an image ref an img's src takes, its picture the frame due now (docs/video.md). Its
 * id is 0 when it cannot play (an ESP32, a preview of one, a missing file): error says why, and an img of it draws nothing.
 */
interface FrameOSVideoRef extends FrameOSImageRef {
  video: string;
  src?: string;
  /** loading until its first frame; ended once the last frame showed (not with loop); error: see error. */
  state: "loading" | "playing" | "paused" | "ended" | "error";
  /** Where it is, in seconds. */
  time?: number;
  /** Its length in seconds; null for a live stream (a camera) or one that does not say. */
  duration?: number | null;
  live?: boolean;
  /** The source's own size and frames a second, once known. */
  videoWidth?: number;
  videoHeight?: number;
  fps?: number;
  /** What decodes it: "software", or the frame's hardware ("h264_v4l2m2m" on a Pi 0 to 4, "vaapi"). */
  decoder?: string;
  /** True when the decoder could not keep up and plays with shortcuts (a softer picture). */
  fast?: boolean;
  /** True while its sound is heard (FrameOS 2026.12.7+): it has one, it is not muted, and the frame has an output. */
  audio?: boolean;
  /** Its sound as the frame's mixer lists it (FrameOS 2026.12.7+): see FrameOSSoundSource. */
  source?: string;
  mixer?: FrameOSMixerLevel;
  /** What is heard of it now, when asked with bars / wave (FrameOS 2026.12.7+). */
  bars?: number[];
  wave?: number[];
  peak?: [number, number];
  /** Its file's tags, when it says them (FrameOS 2026.12.7+). */
  meta?: { title?: string; artist?: string };
  error?: string;
}
/** The owner's level for one sound, set on the frame page's mixer and kept by the sound's source key. */
interface FrameOSMixerLevel {
  /** 0 to 100, under the frame's volume. */
  volume: number;
  muted: boolean;
}
/** A 10-band equalizer (Winamp's bands: 60, 170, 310, 600, 1k, 3k, 6k, 12k, 14k, 16k Hz), each in dB, -12 to 12. */
interface FrameOSEqualizer {
  /** Before the bands, in dB, -12 to 12 (0 by default). */
  preamp?: number;
  /** Ten gains in dB, lowest band first; missing ones are 0. */
  bands?: number[];
}
/** What the source's own tags and stream say of it, where they say it. */
interface FrameOSSoundMeta {
  /** The tags of a file (ID3, Vorbis comments, MP4). */
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  date?: string;
  track?: string;
  /** A radio's current song (its ICY StreamTitle), as it changes. */
  stream?: string;
  /** A radio's name (icy-name). */
  name?: string;
  /** "mp3", "aac", "opus", "vorbis", "flac", "pcm_s16le", ... */
  codec?: string;
  /** kbit/s. */
  bitrate?: number;
  /** Hz. */
  rate?: number;
  channels?: number;
}
/**
 * What frameos.audio returns: a sound with no picture (docs/audio.md). Its id is 0 when it cannot play (an ESP32
 * before FrameOS 2026.12.7, a plane's render, a missing file): error says why; and 0 with state "stopped" when asked
 * by key alone and nothing plays under it.
 */
interface FrameOSAudioRef {
  __frameosType: "audio";
  id: number;
  audio: string;
  /** Its key in the frame's mixer, "<scene id>/<key>": app.frame.sound.sources lists it so (FrameOS 2026.12.7+). */
  source?: string;
  src?: string;
  /** loading until it is heard; ended at its end (not with loop); stopped: released, stopped on the frame page, or never started; error: see error. */
  state: "loading" | "playing" | "paused" | "ended" | "stopped" | "error";
  /** Where it is, in seconds. */
  time?: number;
  /** Its length in seconds; null for a live stream or one that does not say. */
  duration?: number | null;
  live?: boolean;
  /** The app's share of the frame's volume, as last asked. */
  volume?: number;
  muted?: boolean;
  /** True when an output takes it: false when the frame has none, or something mutes it. */
  audible?: boolean;
  /** True when it plays on after its scene stops showing (the default for frameos.audio). */
  background?: boolean;
  /** When the frame's mixer ends it, in ms since 1970; null when it plays on (FrameOS 2026.12.7+). */
  stopAt?: number | null;
  /** The owner's level for it (the frame page's mixer). */
  mixer?: FrameOSMixerLevel;
  meta?: FrameOSSoundMeta;
  /** What is heard of it now, when asked with bars / wave: bars 0..1 lowest first, wave -1..1, peak 0..1 per channel. */
  bars?: number[];
  wave?: number[];
  peak?: [number, number];
  error?: string;
  /** What it cannot do where it plays, in words a scene can show: in the browser's preview, that it waits for a click on the page, or plays without its equalizer and bars where its server does not let a page read it (FrameOS 2026.12.7+). */
  note?: string;
}
/** One sound the frame's mixer has now (app.frame.sound.sources). */
interface FrameOSSoundSource {
  /** Its stable key: "<scene id>/<key>" for a scene's sound, "feedback" for the frame's signals. */
  source: string;
  /** The scene it is of ("" for the feedback), and its key there. */
  scene: string;
  key: string;
  kind: "audio" | "video" | "feedback" | "record";
  state: "loading" | "playing" | "paused" | "ended" | "stopped" | "error";
  background: boolean;
  /** The owner's level for it, 0 to 100, and its mute. */
  volume: number;
  muted: boolean;
  /** The kind of output it plays on now ("" none; a recording plays on none). */
  output: string;
  /** What the frame page names it by (a file's name, a radio's host), when it has one. */
  label?: string;
  /** When it ends (frameos.audio's stopAt), in ms since 1970. */
  stopAt?: number;
  /** Each channel's level now, 0 to 1. */
  peak?: [number, number];
  /** What its tags say, when they say it (never its src). */
  meta?: { title?: string; artist?: string; stream?: string; name?: string };
}
/**
 * What frameos.record returns (docs/audio.md "Recording"). Its id is 0 when it cannot record (no microphone, the
 * microphone off, no permission, the preview): error says why.
 */
interface FrameOSRecordingRef {
  __frameosType: "recording";
  id: number;
  record: string;
  /** The file it writes, in the assets, its extension its format's. */
  to: string;
  storage?: string;
  /** What it writes: "wav" (16-bit PCM), "wav-adpcm" (IMA ADPCM, an ESP32's), "opus" (Ogg Opus), "m4a" (AAC). */
  format: "wav" | "wav-adpcm" | "opus" | "m4a";
  /** starting until the input is open; done once the file is whole (stopRecord, maxSeconds, the scene gone). */
  state: "starting" | "recording" | "paused" | "done" | "error";
  /** Seconds recorded. */
  time: number;
  /** The file's size so far, in bytes. */
  bytes: number;
  /** The kind of input it hears ("usb", "i2s", "pdm", "codec"). */
  input?: string;
  /** What it hears now, when asked with bars / wave; peak 0..1 per channel (a meter). */
  bars?: number[];
  wave?: number[];
  peak?: [number, number];
  error?: string;
}

interface FrameOSNodeRef {
  __frameosType: "node";
  nodeId: number;
}

interface FrameOSSceneRef {
  __frameosType: "scene";
  sceneId: string;
}

interface FrameOSColorRef {
  __frameosType: "color";
  color: string;
}
interface FrameOSStreamRef { __frameosType: "streamRef"; id?: number; spool?: string; }

/** One scene of the store, as the listing for frames serves it (/api/store/device/scenes). */
interface FrameOSStoreScene {
  id: string;
  name: string;
  category: string | null;
  /** The store's newest version. */
  version: number;
  by: string;
  /** The description, cut to a line or two. */
  about: string;
  /** The cover as a path on the store's host ("/api/store/scenes/<id>/image?version=N"): prefix the store's url. Null without one. */
  image: string | null;
}
/** What frameos.code("read") says: the code editor's host (docs/code-editor.md). */
interface FrameOSCodeFacts {
  /** The action running ("ask", "save"), else "". One at a time. */
  busy: string;
  /** The last action's refusal ("no_plane", "needs_owner", "ai_unavailable", "panel_locked", ...), else "". */
  error: string;
  /** The last action that worked ("ask", "save"), else "". */
  done: string;
  /** The AI's last scene, read whole with frameos.code("draft"); null without one. */
  draft: { id: string; name: string; summary: string } | null;
  /** An AI can be asked: the frame has a control plane. */
  ask: boolean;
  /** A scene can be saved here. */
  save: boolean;
  /** The browser preview's host: it reads scenes and saves or asks nothing. */
  previewOnly?: boolean;
}
/** What frameos.transfer("read") says: files between the assets and the computer showing the frame. */
interface FrameOSTransferFacts {
  /** Files can be picked on the computer and added (op "upload"). */
  upload: boolean;
  /** A file can be saved to the computer (op "download"). */
  download: boolean;
  /** "upload" or "download" while the person at the computer has not answered yet, else "". */
  busy: string;
  /** The last one that worked ("upload", "download"), else "". */
  done: string;
  /** How many files the last one moved. */
  count: number;
  /** Why the last one did not: "cancelled", "too_big", "failed", else "". */
  error: string;
  /** Moves by one at every answer: compare it with the last you saw to know one came. */
  seq: number;
}
/** What frameos.store() says: the scene store as this frame's host knows it (docs/scene-store.md). */
interface FrameOSStore {
  /** The store this frame browses: its cloud provider, else FrameOS Cloud. The app fetches its listing for frames
   * from it (/api/store/device/scenes?version=...): a page of FrameOSStoreScene at a time. */
  url: string;
  /** This frame's FrameOS: the listing offers only what runs on it. */
  version: string;
  /** The action running ("install", "preview", "update", "updateAll", "remove", "discard"), else "". One at a time. */
  busy: string;
  /** The last action's refusal ("offline", "too_many_scenes", "panel_locked", ...), else "". */
  error: string;
  /** The last action that worked, else "": "uptodate" for an update with nothing newer. */
  done: string;
  /** Every scene on the frame that came from the store: its id here, its store scene and the version it is. */
  installed: { id: string; store: string; v: number }[];
  /** The store scene this frame previews, until it is installed or discarded. */
  preview: { store: string; id: string; name: string } | null;
  /** The store scenes on the frame its control plane has a newer version of: the version it has (from) and the
   * newest (to); asks: what the new one may do that this one may not ("frame", "assets-write", ...).
   * Absent with no control plane and while not known yet (FrameOS 2026.11.15+). */
  updates?: { store: string; name: string; from: number; to: number; asks?: string[] }[];
  /** A scene not from the store may be removed too (a frame with no control plane). */
  removeAny: boolean;
  /** The browser preview's host: Preview, Show and Discard only, and "preview_only" for install, update and remove. Absent on a frame. */
  previewOnly?: boolean;
}
/** What frameos.frame("read") says: the facts the frame page shows (docs/scene-settings.md "The frame page"). */
interface FrameOSFrameFacts {
  /** Absent where there is no network to set from the frame (the browser preview). */
  wifi?: {
    /** "connected", "connecting", "notFound", "auth", "hotspot", "unset" or "off". */
    state: string;
    ssid: string;
    ip?: string;
    /** The signal in dBm, while connected. */
    rssi?: number;
    /** The setup hotspot's name, while it is up. */
    hotspot?: string;
    /** The networks in range by name, from the last scan. */
    networks: string[];
    scanning: boolean;
    /** A password is saved. */
    password: boolean;
  };
  rotate: number;
  renderScale: number;
  battery?: { percent: number };
  /** The control plane that manages the frame, when one does. */
  managedBy?: string;
  version?: string;
  /** The device commands this host runs besides render and reboot ("restart" on a Raspberry Pi). */
  actions: string[];
  /** What the last apply could not do. */
  note?: string;
}

/**
 * What JSX makes in an app (.tsx): get() can return it as its image. An <svg>
 * is drawn as it is; any other element is a UI laid out with Tailwind classes
 * (className="flex items-center gap-2 p-4 bg-slate-900 text-white") —
 * docs/jsx-ui.md has what is supported. <img src={...}> takes the image
 * frameos.fetchImage or frameos.loadAssetImage returned.
 */
interface FrameOSElement { type: string; props: Record<string, any>; }
/** What a handler gets: the pointer event, and where in the element it was. */
interface FrameOSUiEvent {
  type: "tap" | "doubleTap" | "longPress" | "swipe" | "pinch" | "pointerDown" | "pointerUp" | "pointerMove" | "change" | "keyDown";
  x: number;
  y: number;
  localX: number;
  localY: number;
  /** The element's size, in scene pixels: localX / width is how far along it the pointer is, at any frame size. Absent before 2026.10.22. */
  width?: number;
  height?: number;
  pointerId?: number;
  pointerType?: "mouse" | "touch" | "pen";
  /** A swipe's way: "left", "right", "up" or "down". */
  direction?: "left" | "right" | "up" | "down";
  /** A swipe's start; a pinch's point between its fingers when the second went down (x, y: when the first lifted). */
  startX?: number;
  startY?: number;
  /** A pinch's spread: how far apart the fingers ended over how far apart they began (below 1 drawn together). Absent before 2026.11.10. */
  scale?: number;
  /** A pointerMove that stands for moves no handler heard (they came while the frame was busy): where those were, x, y, x, y, ... oldest first, from the element's corner as localX and localY. A drawing keeps them all. Absent when there were none, and before 2026.11.15. */
  points?: number[];
  /** onChange of an <input> or <textarea>: its text now (also as target.value, as in React). */
  value?: string;
  target?: { value: string };
  /** onKeyDown of a field: the key ("a", "Enter", "Backspace"). */
  key?: string;
  [key: string]: any;
}
interface FrameOSElementProps {
  className?: string;
  /**
   * The desktop's look for a role of its theme: "page", "bar", "button", "primary", "selected", "field", "option",
   * "picked", "switch", "switchOn", "knob", "knobOn", "muted", "accent", "card", "tile", "tileLit", "keyboard", "key",
   * "keyMod", "keyLit" (docs/jsx-ui.md "Themes"). Where a layout around the scene gives a theme (a desktop and its
   * windows), the role's colors, borders and corners take the place of the element's own; with none, or a role the
   * theme leaves out, it keeps its classes. An element without it always keeps its own; role is not used for this
   * (FrameOS 2026.11.10+; ignored before).
   */
  look?: string;
  children?: any;
  src?: FrameOSImageRef | { image: FrameOSImageRef | null } | null;
  /** A tap on the element; the frame renders again after it. */
  onClick?: (event: FrameOSUiEvent) => void;
  onDoubleClick?: (event: FrameOSUiEvent) => void;
  onLongPress?: (event: FrameOSUiEvent) => void;
  /** A press on the element. Like onPointerMove and onPointerUp, returning false asks for no render: what it did shows with the next one (2026.11.15+; a render after every one before). */
  onPointerDown?: (event: FrameOSUiEvent) => boolean | void;
  onPointerUp?: (event: FrameOSUiEvent) => boolean | void;
  /** The pointer moved: over the element, or anywhere while a press it took is held (captured until the release). e.points has where it passed since the move before. Return false to keep the frame from rendering for it, as a drawing does on e-paper between pieces of a stroke. */
  onPointerMove?: (event: FrameOSUiEvent) => boolean | void;
  /** A swipe that began on the element, with its direction; one in from the screen edge is the frame's. */
  onSwipe?: (event: FrameOSUiEvent) => void;
  /** Two fingers that began on the element moved, as one event when the first lifts: e.scale, e.startX/startY, e.x/y. Neither finger is a tap or a swipe then. Absent before 2026.11.10. */
  onPinch?: (event: FrameOSUiEvent) => void;
  /** <input> and <textarea>: the text shown (keep it in a variable, set it in onChange), a hint while empty, and the kind of field. */
  value?: string | number;
  placeholder?: string;
  /** <input> and <textarea>: the field takes the keyboard when it first shows with this true (a search opened by a button). FrameOS 2026.12.8+; ignored before. */
  autoFocus?: boolean;
  type?: "text" | "password" | "number";
  /** Every edit of a field, with its text now: e.value, or e.target.value. onInput is the same. Absent before 2026.10.22. */
  onChange?: (event: FrameOSUiEvent) => void;
  onInput?: (event: FrameOSUiEvent) => void;
  /** A key typed into a field (on the screen's keyboard or a real one), before it is applied: e.key. */
  onKeyDown?: (event: FrameOSUiEvent) => void;
  [attribute: string]: any;
}
/**
 * <Scene id="..." /> draws another scene of this frame, at the place and size the UI
 * gives it (flex-1 unless the classes say). Other props are that scene's state. It renders on its
 * own schedule. FrameOS 2026.11.5+.
 */
declare const Scene: string;
/**
 * <yield />: where a layout shows the scene it wraps (docs/scene-layouts.md).
 * FrameOS 2026.11.5+.
 */
declare namespace JSX {
  type Element = FrameOSElement;
  interface ElementChildrenAttribute { children: {}; }
  interface IntrinsicElements { [tag: string]: FrameOSElementProps; }
}
/**
 * memo(Component), as React's: called with props shallow-equal to the call
 * before at its place (its key, else its place and type), the component does
 * not run and the frame takes its layout and drawing back as they were.
 */
declare function memo<P extends Record<string, any>>(component: (props: P) => any): (props: P & { key?: string | number }) => any;
/**
 * signal(value): a value a component reads through .value, which subscribes
 * it. Setting it redraws only the components that read it, without running
 * get() (docs/jsx-ui.md "Signals"). .peek() reads without subscribing.
 * FrameOS 2026.11.14+.
 */
interface Signal<T> { value: T; peek(): T; }
declare function signal<T>(value: T): Signal<T>;
/**
 * React's hooks, for a component (get() is the root one) of the tree the
 * frame keeps (FrameOS 2026.12.7+, docs/jsx-ui.md "Components and their state"): the
 * same hooks in the same order at every run. Setting a component's state
 * redraws that component alone, without get(). The state lives with the
 * app's interpreter, which a frame may let go between renders: what must
 * outlive it goes in app.state (setState) or frameos.remember.
 */
declare function useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
declare function useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): [S, (action: A) => void];
declare function useReducer<S, A, I>(reducer: (state: S, action: A) => S, initial: I, init: (initial: I) => S): [S, (action: A) => void];
declare function useMemo<T>(make: () => T, deps: readonly any[]): T;
declare function useCallback<T extends (...args: any[]) => any>(fn: T, deps: readonly any[]): T;
declare function useRef<T>(initial: T): { current: T };
/**
 * Runs once the tree is read and before it is drawn, when the component is
 * new, when a dep changed, or at every run without deps; what it sets is
 * drawn by the same render. Return a cleanup: it runs before the effect runs
 * again and when the component leaves.
 */
declare function useEffect(effect: () => void | (() => void), deps?: readonly any[]): void;
declare function useLayoutEffect(effect: () => void | (() => void), deps?: readonly any[]): void;
interface Context<T> { Provider: (props: { value: T; children?: any }) => any; }
/** A value components read with useContext, from the nearest <Ctx.Provider value={...}> above them. */
declare function createContext<T>(defaultValue: T): Context<T>;
declare function useContext<T>(context: Context<T>): T;

interface FrameOSApp {
  nodeId: number;
  nodeName: string;
  category: string;
  config: FrameOSAppConfig;
  state: Record<string, any>;
  frame: {
    /** The panel's width; for a .tsx or .jsx app, divided by the render scale. */
    width: number;
    /** The panel's height; for a .tsx or .jsx app, divided by the render scale. */
    height: number;
    rotate: number;
    assetsPath: string;
    /** The places the asset calls reach, each with the name to show it by. The assets folder ("assets", the
     * default) and, on an ESP32 with a TF card in, its internal storage ("internal") beside it. Pass an id as
     * the storage option of the asset calls that read, and of makeAssetFolder and deleteAsset (FrameOS 2026.11.11+;
     * undefined before; writeAsset, appendAsset and streams reach the assets folder alone). */
    storages?: { id: "assets" | "internal"; name: string }[];
    timeZone: string;
    /** The frame's debug setting (FrameOS 2026.10.13+; undefined before). */
    debug?: boolean;
    /** An ESP32-class runtime, or the preview running as one (FrameOS 2026.10.13+; undefined before). */
    embedded?: boolean;
    /** The render scale that applies to the scene. A .tsx or .jsx app's sizes are the panel's
     * divided by it, and its JSX is drawn that many times larger (FrameOS 2026.10.22+; undefined before). */
    scale?: number;
    /** Whether a change shows as soon as it is drawn (an LCD, an HDMI screen). False where each change costs a
     * refresh, as on e-paper today. Follow a finger, animate and show presses only where it is true, and wait
     * for a finger to lift where it is false (FrameOS 2026.11.10+; undefined before, where paper is its
     * opposite, so read app.frame.fast ?? !app.frame.paper). The same in get(), init(), onEvent, a handler
     * and after an await. */
    fast?: boolean;
    /** Whether the panel draws in inks, as e-paper (and a monochrome OLED) does: every other shade is dots
     * of them, so draw nothing small or thin in a grey or a pale color there. With color true it is still a
     * color panel: a picture keeps its colors. It says how the panel looks. Whether a change
     * costs a refresh is fast, which a fast e-paper would say true with paper true (FrameOS 2026.11.5+;
     * undefined before; until 2026.11.10 it stood for both, and an ESP32 said true on an LCD outside get()). */
    paper?: boolean;
    /** Whether the panel shows colors (an LCD, an HDMI screen, a four-, six- or seven-ink e-paper). False on
     * a black-and-white or grey panel, where a scene reads better drawn in high contrast (FrameOS 2026.11.6+;
     * undefined before, so treat undefined as color). The same in every phase, as fast. */
    color?: boolean;
    /** Whether only the circle inside the panel's square shows and takes touches, as on the HyperPixel 2.1 Round
     * and the Waveshare ESP32-S3-Touch-AMOLED-1.75. The corners are drawn but never seen, so an app that draws the
     * whole panel keeps its text and buttons inside the circle, or inside the square inside it (FrameOS
     * 2026.11.15+; undefined before, so treat undefined as square). */
    round?: boolean;
    /** How round the glass's corners are, in the app's pixels, where it cuts them off (the ESP-Mosaico, a watch):
     * 0 where they are square, and on a round panel, which is round. An app that draws the whole panel keeps
     * text and buttons clear of them: a bar along the top or bottom pads its ends by Math.ceil(cornerRadius *
     * 0.6), anything else at a corner sits Math.ceil(cornerRadius * 0.35) in from both edges, the rest may touch
     * the edges (FrameOS 2026.12.7+; undefined before, so treat undefined as 0). */
    cornerRadius?: number;
    /** The name of the scene showing. A layout's app gets the name of the scene it wraps (FrameOS 2026.11.5+;
     * undefined before). */
    sceneName?: string;
    /** True in a layout's app while it wraps a built-in scene (the scene list, the settings). Returning a bare <yield />
     * then gives that scene the whole panel (FrameOS 2026.11.5+; undefined before). */
    systemScene?: boolean;
    /** True in a layout's app while the scene it wraps has the keyboard on the screen up. The keyboard is the
     * frame's then, at the bottom of the panel with the layout laid out above it (on a desktop, a window over the
     * others); returning a bare <yield /> gives the scene all the room it leaves (FrameOS 2026.11.14+; undefined before). */
    typing?: boolean;
    /** True in a layout's app while the scene it wraps asks for the whole panel, by its field with role "fullScreen"
     * (a boolean the person at the frame sets in the scene's settings), else by its settings.fullScreen. Return a
     * bare <yield /> then, as a reader or a photo wants no bar around it (FrameOS 2026.11.15+; undefined before, and
     * whenever it is false). */
    fullScreen?: boolean;
    /** True in a layout's app while the scene it wraps shows only because a built-in scene (the scene list, the
     * settings) went back to it on its own, by its Close or Cancel or its timeout. A desktop then opens no window
     * again for a scene that was closed or put away; a scene picked in the list is not one (FrameOS 2026.11.14+;
     * undefined before, and whenever it is false). */
    wentBack?: boolean;
    /** The battery's charge from 0 to 100, on an ESP32 frame with a battery. Undefined elsewhere, so check
     * before drawing it (FrameOS 2026.11.5+; undefined before). */
    batteryPercent?: number;
    /** Whether the battery takes charge, on an ESP32 frame that can tell: false once it is full, or unplugged.
     * A scene or a layout that reads it is drawn again when the cable goes in or comes out. Undefined
     * elsewhere, so check before drawing it (FrameOS 2026.12.6+; undefined before). */
    batteryCharging?: boolean;
    /** The Wi-Fi signal in dBm, about -50 strong and -85 weak, on an ESP32 frame. Null when it is on no network
     * (FrameOS 2026.12.3+; undefined before): draw that, not nothing. Undefined where the frame cannot tell (a
     * Pi, the preview), so check before drawing it (FrameOS 2026.11.5+; undefined before). */
    wifiRssi?: number | null;
    /** True while the screen is dimmed because nobody touched it (the frame's "Dim when idle" power setting), on
     * an ESP32 frame that sets its screen's brightness: a watch face can leave its seconds hand out then, as the
     * frame may draw it only once a minute ("Draw while dimmed"). A scene that reads it is drawn again when the
     * dim comes or goes. False while lit, undefined elsewhere (FrameOS 2026.12.8+; undefined before). */
    dimmed?: boolean;
    /** True on a frame with an accelerometer (the reTerminal Sticky, the Waveshare 1.75" and 2.06" AMOLEDs): frameos.accelerometer()
     * reads it, and tilt, flick, shake and orientation are heard. Undefined elsewhere (FrameOS 2026.11.17+). */
    accelerometer?: boolean;
    /** True on a frame with a temperature and humidity sensor (the reTerminal Sticky and E-series, the XIAO EE03):
     * frameos.climate() reads it. Undefined elsewhere (FrameOS 2026.12.9+). */
    climate?: boolean;
    /** True where something plays frameos.tone(): an ESP32 frame's buzzer, the speaker that stands in for one or the
     * status LED that lights with the notes (the reTerminal E-series and Sticky, the Waveshare PhotoPainter), the
     * browser preview, a frame its control plane renders for (which plays it if it has a buzzer), and a Raspberry Pi
     * with a sound output (FrameOS 2026.12.7+). Undefined where nothing plays it (FrameOS 2026.11.17+). */
    tone?: boolean;
    /** The frame's sound (docs/audio.md): its volume, 0 to 100, which every sound on the frame plays at, whether it is
     * muted, and the kind of output each kind of sound goes to now ("hdmi", "headphones", "usb", "i2s", "speaker",
     * "buzzer", "browser"; "" for none): feedback (frameos.tone) and media (a video's soundtrack, frameos.audio). record is the
     * kind of input frameos.record hears now ("usb", "i2s", "pdm", "codec"; "" for none, or the microphone off),
     * microphoneOff the owner's switch that stops every microphone.
     * sources are the sounds the frame's mixer has now, each with the owner's level for it: a player shows what plays
     * in the background. A scene shows the levels or says when nothing will be heard; it never sets the frame's or
     * another sound's. Undefined where the frame says nothing of it: a Raspberry Pi, an ESP32 and the browser's
     * preview, where the page plays and media is "browser", have it (FrameOS 2026.12.7+); a plane's render never does. */
    sound?: { volume: number; muted: boolean; feedback: string; media: string; record: string; microphoneOff: boolean; sources: FrameOSSoundSource[] };
    /** True where frameos.video plays: a Linux frame with ffmpeg (a Raspberry Pi; Buildroot images have it). False on
     * an ESP32, in the preview, on an Android frame and on a Pi without ffmpeg: offer a film only where it is true.
     * frameos.audio plays where it is true too, and in the browser's preview, heard where app.frame.sound.media is
     * not "" (FrameOS 2026.12.7+; undefined before). */
    video?: boolean;
    /** The id of the scene showing; a layout's app gets the id of the scene it wraps, the one its <yield />
     * shows (FrameOS 2026.11.8+; undefined before). */
    sceneId?: string;
    /** The frame's scenes, { id, name } in its scene list's order, layouts left out, on a frame that runs
     * scenes side by side (a Raspberry Pi, an ESP32). There a layout's <Scene id> is that scene itself,
     * running in its window while another has the focus, so a layout can be a desktop of windows. Undefined
     * where one scene runs at a time (the preview of one scene) (FrameOS 2026.11.8+; undefined before).
     * windowSize is a scene's own size for a new window, "WxH" (its settings.windowSize), where it says
     * one (FrameOS 2026.11.10+). icon is the scene's icon, where it has one (its settings.icon): one SVG
     * path in a 0 0 24 24 box, drawn as <svg viewBox="0 0 24 24"><path d={icon} fill="currentColor" /></svg>
     * (FrameOS 2026.11.10+). category is the scene's category by its name ("Photos", "Clocks & time"; its
     * settings.category), where it has one, to group a list of scenes by, those without one last as Other
     * (FrameOS 2026.11.10+). opens is the file types the scene opens, their extensions as the scene's
     * settings.opens has them ("pdf", "txt md json"), where it names some. Such a file goes to the scene with
     * setCurrentScene, its public field file set to "<storage>:<path>" (FrameOS 2026.11.15+). */
    scenes?: { id: string; name: string; windowSize?: string; icon?: string; category?: string; opens?: string }[];
    /** The built-in scenes (the scene list, a scene's settings, the frame's page) the focus left for another
     * window without their going back, so still open beside the scene showing, their page and edits as they were.
     * A desktop keeps such a one's window and closes it once it is gone from here, on a frame that runs scenes
     * side by side (FrameOS 2026.11.14+; undefined before, and where scenes run one at a time). */
    keptOpen?: string[];
    /** How many of those scenes may run at once, the one in front included, where that is limited (2 on an
     * ESP32 with 8 MB of PSRAM, 1 beside a 13.3-inch colour panel's canvas, 4 with more). A desktop opening
     * one more closes the one that had the focus longest ago. Undefined where there is no limit (a Raspberry
     * Pi) (FrameOS 2026.11.8+; undefined before). */
    windows?: number;
    /** The theme of the desktop around the scene, its roles' classes (a string, or a list of boxes one inside the
     * other), for what look cannot color, as an SVG's fill in the accent's color. Undefined with no desktop or one in
     * its own look (FrameOS 2026.11.10+; undefined before). */
    theme?: Record<string, string | string[]>;
    /** The frame's event map, what its keys and swipes do whatever scene shows (docs/events.md "Event map"), each
     * rule { event, match, emit?, as? }: a button rule matches { label, action } ("press", "doublePress",
     * "triplePress", "longPress"), an edgeSwipe rule { edge }. For a layout that labels the keys beside the glass. Undefined where
     * the frame has none (the preview of a scene) (FrameOS 2026.11.14+; undefined before). */
    eventMap?: { event: string; match?: Record<string, any>; emit?: string; as?: Record<string, any> }[];
    /** True on a frame whose keys are listed and none of them moves anything (no arrows, no Next or Prev): a list
     * there walks on a press and opens on a hold. Undefined elsewhere (FrameOS 2026.12.6+; undefined before). */
    arrowless?: boolean;
    /** True where the frame offers its own page (Wi-Fi, display, updates, …), opened with
     * frameos.dispatch('sceneSettings', { page: 'frame' }): not where no runtime has one, nor while its control
     * plane turned the settings on the screen off (FrameOS 2026.12.6+; undefined before). */
    framePage?: boolean;
    /** True while the app is drawn in a window of a desktop layout, not on the whole panel (FrameOS 2026.12.6+;
     * undefined before). */
    inWindow?: boolean;
  };
  initialized?: boolean;
  log(...args: any[]): void;
  logError(...args: any[]): void;
  [key: string]: any;
}

/** What each built-in scene event carries in `context.payload` (docs/events.md). */
interface FrameOSEventPayloads {
  /** Once per scene, when it is first loaded and its apps are ready — before its first open and render. */
  init: Record<string, any>;
  /** Render the scene. Triggered according to the scene's refresh interval, or when explicitly requested. */
  render: Record<string, any>;
  /** Every time the scene becomes the frame's current scene: at boot, and whenever the frame switches to it, including switching back. */
  open: { sceneId: string };
  /** When the frame switches away from the scene to another one. Carries no payload. */
  close: Record<string, never>;
  /** When a key is pressed on a keyboard (or held: `repeat`). `code` is the physical key (`KeyA`, `ArrowLeft`), `key` what it means under the frame's keyboard layout (`a`, `A`, `Enter`). */
  keyDown: { code: string; key: string; repeat: boolean; shift: boolean; ctrl: boolean; alt: boolean; meta: boolean; linuxCode?: number };
  /** When a key is released on a keyboard */
  keyUp: { code: string; key: string; shift: boolean; ctrl: boolean; alt: boolean; meta: boolean; linuxCode?: number };
  /** Text a key press produced under the frame's keyboard layout, one event per printable key (Ctrl/Alt/Meta chords produce none). Made by the dispatcher from `keyDown`; a preview forwards the browser's `beforeinput`. */
  textInput: { text: string };
  /** When a pointer (a finger, a mouse, a pen) moves (not logged). A move that stands for others the scene did not hear (they came while it was busy) lists where those were in `points`, x, y, x, y, ... oldest first, in the units of `x` and `y`. A move, a press and a release say when they were seen in `atMs` (ms on the frame's monotonic clock: the driver's stamp where it gives one, else when the frame took the event), so a reader timing a finger times the glass and not the queue: an ESP32 delivers its touch reports between renders. */
  pointerMove: { x: number; y: number; pointerId: number; pointerType: string; buttons: number; points?: any; atMs?: number };
  /** When a pointer button is pressed or a finger touches the panel (not logged). The position is on every pointer event. A modifier key held on a keyboard (Linux, the preview) adds `shift`, `ctrl`, `alt` or `meta` as true. */
  pointerDown: { x: number; y: number; button: number; buttons: number; pointerId: number; pointerType: string; shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean; atMs?: number };
  /** When a pointer button is released or a finger lifts (not logged) */
  pointerUp: { x: number; y: number; button: number; buttons: number; pointerId: number; pointerType: string; atMs?: number };
  /** When a pointer that was down is lost without a release: the queue overflowed, the device went away. A scene holding a drag lets go. */
  pointerCancel: { x: number; y: number; pointerId: number; pointerType: string };
  /** When a mouse moves (not logged). An alias of `pointerMove` with its old payload. */
  mouseMove: { x: number; y: number };
  /** When a mouse button is pressed (not logged). An alias of `pointerDown` with its old payload. */
  mouseDown: { button: number };
  /** When a mouse button is released (not logged). An alias of `pointerUp` with its old payload. */
  mouseUp: { button: number };
  /** A press and release in one place, within `gestures.tapMs`. Made by the dispatcher from `pointerDown` / `pointerUp` on every host. A modifier key held adds `shift`, `ctrl`, `alt` or `meta` as true, as on `pointerDown`. */
  tap: { x: number; y: number; pointerId: number; pointerType: string; shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean };
  /** A second `tap` in the same place within `gestures.doubleTapMs` of the first. The first tap is delivered too. */
  doubleTap: { x: number; y: number; pointerId: number; pointerType: string };
  /** A pointer held in one place for `gestures.longPressMs`. Delivered while it is still held where the host ticks the dispatcher, on release otherwise; no `tap` follows it. */
  longPress: { x: number; y: number; durationMs: number; pointerId: number; pointerType: string };
  /** A press and a release at least `gestures.swipeMinPx` apart, in one of four directions. */
  swipe: { direction: string; x: number; y: number; startX: number; startY: number; pointerId: number; pointerType: string };
  /** Two fingers (or pens) down together that moved, when the first of them lifts: `scale` is how far apart they are then over how far apart they were when the second went down (above 1 spread out, below 1 drawn together), `startX` / `startY` the point between them then and `x` / `y` the point between them now. The two make no `tap`, `longPress` or `swipe` of their own. One event for the whole gesture, as a `swipe` is for a drag: what e-paper and a frame rendered on its plane zoom by. */
  pinch: { scale: number; x: number; y: number; startX: number; startY: number; pointerId: number; pointerType: string };
  /** A finger or a pen that went down within `gestures.edgePx` of an edge of the screen and moved quickly away from it, as on a phone: at least `gestures.edgeSwipePercent` of the screen across that edge (and `gestures.swipeMinPx`) within `gestures.edgeSwipeMs` of going down. `edge` is where it started, `direction` the way it went. The frame takes that touch: the scene hears no pointerDown, pointerMove or pointerUp of it, so a slider under it stays as it was. A touch there that lifts, holds, moves along the edge or moves away too slowly (a stroke drawn near the edge) is the scene's after all, with its pointerDown a little late. Not a mouse. */
  edgeSwipe: { edge: string; direction: string; x: number; y: number; startX: number; startY: number; pointerId: number; pointerType: string };
  /** When a mouse wheel is scrolled (not logged). Deltas are wheel notches, and a trackpad's fractions of one; deltaY is positive when scrolling down (towards the user), deltaX when scrolling right. */
  wheel: { deltaX: number; deltaY: number; x: number; y: number };
  /** The frame tipped toward one side of its picture and stayed tipped (docs/accelerometer.md): `direction` is the side that went down, `x` and `y` how far it leans then, in g along the picture's axes (x to its right, y to its bottom). Measured from how the frame rested before, so it works lying on a table and held in a hand alike: past `motion.tiltG` and still there after `motion.tiltHoldMs`. It comes again only once the frame has rested for `motion.restMs`. A frame with an accelerometer: the reTerminal Sticky, the Waveshare 1.75" AMOLED. */
  tilt: { direction: string; x: number; y: number };
  /** The frame tipped toward one side of its picture past `motion.tiltG` and straight back within `motion.tiltHoldMs`: a flick of the wrist, as one turns a page (docs/accelerometer.md). `direction` is the side that dipped, `x` and `y` the deepest of it in g. A flick is never also a tilt. The frame's event map binds it like a key: a flick right as `next`, left as `prev`. */
  flick: { direction: string; x: number; y: number };
  /** The frame was shaken: `motion.shakeCount` jolts of more than `motion.shakeG` away from gravity within `motion.shakeMs` (docs/accelerometer.md). `strength` is the hardest of them, in g. Once a shake is heard the next one needs the frame to rest for `motion.restMs` first. */
  shake: { strength: number };
  /** The frame came to rest in another position (docs/accelerometer.md): standing on one of its sides or lying flat, for `motion.restMs`. `position` is one of `motion.positions`, next to the way the frame was set up (its rotation in the settings): `upright`, `turnedLeft` (turned a quarter to the left, its left side down), `turnedRight`, `upsideDown`, `faceUp` or `faceDown`. `rotate`, while it stands, is the rotation that shows the picture upright; auto-rotate (the frame's setting) turns the picture by the same reading. */
  orientation: { position: string; rotate?: number };
  /** Turn the screen on */
  turnOn: Record<string, never>;
  /** Turn the screen off */
  turnOff: Record<string, never>;
  /** Turn the screen off when it is on, and on when it is off. The scene hears the `turnOn` or `turnOff` it became. */
  toggleScreen: Record<string, never>;
  /** A GPIO button going `down` or `up`, the moment it happens. `up` says how long it was held. */
  gpio: { pin: number; label: string; role: string; action: string; durationMs?: number; wake?: boolean; claimed?: boolean; atMs?: number; level?: number };
  /** A GPIO button pressed: a `press`, a `doublePress`, a `triplePress` or a `longPress`, one event per press. */
  button: { pin: number; label: string; role: string; action: string; durationMs?: number; wake?: boolean; atMs?: number };
  /** Set the scene's public state. This is not used for private state changes. */
  setSceneState: { state?: any; render?: boolean };
  /** Switch the frame to another scene: the one `sceneId` names, or with `direction` the `next` / `prev` one in the frame's scene list (the control plane's order, wrapping around; one of the two is required). An optional `state` object is applied to that scene's public state. */
  setCurrentScene: { sceneId?: string; direction?: string; state?: any };
  /** Show the scene switcher (`scenes.switcher`, docs/scene-switcher.md): every scene on the frame as a tile with its title, in the frame's scene list order, to tap or to pick with the buttons. While it shows, go back to the scene it was opened from instead; over the scene settings, open the list in their place. With `stay` the list that shows already stays. The frame's event map binds it to a swipe in from the bottom edge on a touch screen. */
  sceneSwitcher: { swap?: boolean; stay?: boolean; home?: boolean };
  /** Show the scene's settings (`scenes.settings`, docs/scene-settings.md): the public fields of the scene showing, as a form to change and save. While it or the scene switcher shows, go back to the scene they were opened from (without saving) instead; on a desktop, over the switcher, open the settings of the scene it was opened from. The frame's event map binds it to a Home key held, and `{page: "frame"}` to a swipe in from the top edge on a touch screen. */
  sceneSettings: { page?: string };
  /** Go back, as a phone's back gesture does: what that is is the scene's (the photo or the page before; the scene switcher moves its highlight a screenful back, the scene settings close unsaved), and a scene that does not listen for it stays as it is. It never switches the scene. The frame's event map binds it to a swipe in from the left edge on a touch screen. */
  back: Record<string, never>;
  /** Go forward, the other way from `back`: the next photo or page (the scene switcher moves its highlight a screenful on). It never switches the scene. The frame's event map binds it to a swipe in from the right edge on a touch screen. */
  forward: Record<string, never>;
  /** Do to an element of a JSX UI what a person would, by its place in the tree instead of a position: press it (`tap`), type `text` into a field (`type`: the field gets the focus, the text goes in as the on-screen keyboard would put it, at the end, and with `submit` the field's Enter follows; `set` replaces what the field says), or scroll a box that scrolls by `by` of its height (`scroll`). `target` is `<node>:<key>` of a UI of the scene showing, as its screen digest lists it (docs/voice-chat.md, "Voice actions"); a target that is no longer there does nothing. */
  uiAction: { target: string; do?: string; text?: string; submit?: boolean; by?: number };
  /** Lock the screen when it is unlocked, and unlock it when it is locked. While locked, what a person does at the frame (its keys, its glass, its motion) reaches nothing but the rule that sends this again, and the frame sleeps under one picture: the scene asks for no render (what its own code dispatches draws nothing, whatever its interval), and a frame that deep-sleeps does, woken by the keys that unlock it alone. The picture is the scene it was locked on, faded half way to white, or with `scene` that scene's own, drawn at its own pace (a minute apart at least). Over it the keys that unlock are marked black at the edge beside them, with a padlock by them: `icons` says when (`always`, the default; `touch`, for a few seconds after a key or a touch at the frame; `never`), and a lock without `keys` has none to show. `scene` may be the scene showing, which is then drawn as it is, unfaded, at that pace. A frame that deep-sleeps keeps the look of a lock made by a rule of its own event map alone: one sent from elsewhere wakes as a lock with no payload. `keys`: where those keys sit on the panel unrotated, each `[x, y]` a share of its width and height (0 the left or top), turned with the frame as a touch is. The reTerminal Sticky's map binds it to UP and DOWN held together, with one thumb (docs/buttons.md "The screen lock"). */
  screenLock: { keys?: any; scene?: string; icons?: string };
}

interface FrameOSContext {
  /** The name of the event this run is handling. */
  event: keyof FrameOSEventPayloads | (string & {});
  /** That event's payload. */
  payload: any;
  /** Index of the current iteration inside a loop. */
  loopIndex: number;
  /** Key of the current iteration inside a loop. */
  loopKey: string;
  /** Whether the run carries a canvas. */
  hasImage: boolean;
  /** Seconds until the next render. */
  nextSleep: number;
  /** The canvas, when there is one. */
  image?: FrameOSImageRef;
  /** Width of the canvas. In scene pixels, of the canvas this run draws on (a cell's inside render/split); absent when the run has none. */
  imageWidth?: number;
  /** Height of the canvas. In scene pixels, of the canvas this run draws on (a cell's inside render/split); absent when the run has none. */
  imageHeight?: number;
  /** Width the image this app returns will be drawn at, in scene pixels: the decode target the interpreter addressed to this node (the frame, a split cell, or the bounds of a consumer that cannot draw it straight in). Absent when nothing is addressed to the node. An app that fetches a picture asks its source for this size, not app.frame's (2026.10.24+). */
  targetWidth?: number;
  /** Height of that target, in scene pixels; absent with targetWidth (2026.10.24+). */
  targetHeight?: number;
  /** How the consumer places the image into that target: its placement (cover, contain, stretch, center, ...). Absent with targetWidth, and when the consumer's bounds rather than a target were addressed (2026.10.24+). */
  targetFit?: string;
  /** Whether this app draws a round panel's whole canvas: only the circle inside it shows and takes touches, so keep what matters inside that circle (docs/scene-guide.md "Round panels"). False in a window, a split's cell or a layout's hole, and on every other panel; undefined before FrameOS 2026.11.15. */
  round?: boolean;
  /** Whether this scene is drawn again before it is due (a split's panel nothing kept a copy of, a window uncovered on a desktop): show what was shown, and move no slideshow on (2026.12.3+). */
  repainting?: boolean;
  /** How round the glass's corners are, in the app's pixels, where this app draws the panel's whole canvas, or a window, a split's cell or a layout's hole that reaches one of the glass's corners: the radius of the corners the glass cuts off (the ESP-Mosaico, a watch), at most half the room's shorter side, 0 where they are square and on a round panel (which is round). Keep text and buttons clear of them, of all four in a room (it cannot tell which it reaches; docs/scene-guide.md "Rounded corners"). 0 in a room that reaches none; undefined before FrameOS 2026.12.7. */
  cornerRadius?: number;
  [key: string]: any;
}

/** The typed arrays frameos.ops takes. */
type FrameOSTypedArray =
  | Uint8Array
  | Uint8ClampedArray
  | Int8Array
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array;
/** An 8-bit palette frame's cells: one byte each, an index into its palette. */
type FrameOSPixelCells = Uint8Array | Uint8ClampedArray;
/** Up to 256 colors as 0xRRGGBB numbers. */
type FrameOSPalette = number[] | Uint32Array;
declare const frameos: {
  image(spec?: FrameOSImageSpec): FrameOSImageSpec & { __frameosType: "image" };
  /** SVG markup that came from elsewhere (a download, an asset) as an image. A drawing the app makes is JSX returned from a .tsx app's get(), never markup built as a string. */
  svg(svg: string, spec?: FrameOSImageSpec): FrameOSImageSpec & { __frameosType: "image"; svg: string };
  node(nodeId: number): FrameOSNodeRef;
  scene(sceneId: string): FrameOSSceneRef;
  color(color: string): FrameOSColorRef;
  log(...args: any[]): void;
  error(...args: any[]): void;
  setNextSleep(seconds: number): void;
  /** Sends an event as a dispatch node does: render, setCurrentScene, setSceneState, sceneSwitcher, sceneSettings or a
   * custom event of the scene's. An event a scene may not send is logged and dropped (FrameOS 2026.11.5+). */
  dispatch(event: string, payload?: Record<string, any>): void;
  /** The scene store as this frame knows it (docs/scene-store.md): null where there is no store (the browser
   * preview, a frame rendered on its control plane, one whose owner turned the settings on its screen off) and
   * before FrameOS 2026.11.8. Read it every render: what an action did shows up here. */
  store(): FrameOSStore | null;
  /** Which way gravity pulls, in g along the picture's axes as the frame shows it now: x towards its right, y towards
   * its bottom, z out of the glass towards whoever looks at it. Held upright y is about 1, lying face up z is about -1,
   * and shaking adds to it. Read it every frame of an animation (it is 50 readings a second, the latest one). null
   * where the frame has no accelerometer (only the reTerminal Sticky and the Waveshare 1.75" and 2.06" AMOLEDs have one; the
   * browser preview, a Raspberry Pi, a frame rendered on its control plane): fall back on touch or keys there. For a
   * gesture rather than a reading, listen for tilt, flick, shake and orientation (docs/accelerometer.md;
   * FrameOS 2026.11.17+). */
  accelerometer(): { x: number; y: number; z: number } | null;
  /** The air at the frame, off its own sensor: temperature in degrees Celsius and relative humidity in percent, measured
   * again every five seconds at most. The sensor sits in the frame's case, which its electronics warm: correction is
   * added to the temperature (-2 for a frame that reads two degrees high) and the humidity follows from it. null where
   * the frame has no such sensor (only the reTerminal Sticky and E-series and the XIAO EE03 have one; the browser
   * preview, a Raspberry Pi and a frame rendered on its control plane do not) and where it did not answer, which
   * app.frame.climate tells apart (docs/climate.md; FrameOS 2026.12.9+). */
  climate(correction?: number): { temperature: number; humidity: number } | null;
  /** Sounds the frame's buzzer, or the speaker that stands in for one, for a reminder or an alarm: with no arguments
   * the frame's chime (two rising arpeggios, 1.6 s), tone(880, 300) one note of 880 Hz for 300 ms (200 ms when the
   * length is left out), tone([[2093, 120], [0, 60], [3136, 240]]) up to 16 notes in a row, 0 Hz a rest. Pitches
   * are held to 100 to 10000 Hz (a piezo is loudest around 2000 to 4000), a note to 10 to 5000 ms, and a call to 10 s
   * in all. A call while notes sound replaces them. It returns at once and answers true when something plays it (see
   * app.frame.tone), false where nothing plays it, and runtimes before FrameOS 2026.11.17, where it does
   * not exist, so check typeof frameos.tone === "function" first. Call it when something is due, from get() of the
   * render that wakes for it (frameos.setNextSleep), and remember that it rang (frameos.setState): a scene renders
   * again on a tap, and a sound at every render is noise (docs/tones.md). A Raspberry Pi plays it on its sound output
   * (HDMI, the headphone jack, a USB card, a HAT) from FrameOS 2026.12.7, at the frame's volume (docs/audio.md). */
  tone(notes?: number | Array<[number, number]>, ms?: number): boolean;
  /** Asks the frame's host: preview {store, name}, install {store, name, show?: false to stay on this scene}, update
   * {store}, updateAll (every one of store().updates the frame may take, in one push: FrameOS 2026.11.15+), remove
   * {store}, discard. It runs off the render and this scene renders again when it is done (see store().busy). False
   * where there is no host (FrameOS 2026.11.8+). For an app whose config.json permissions include "store" (saving
   * the scene adds it when the code calls this; installing the scene is the owner's yes), and only while the owner
   * allows the settings on the frame's screen: without either it does nothing and answers false (FrameOS 2026.11.15+). */
  storeAction(action: "preview" | "install" | "update" | "updateAll" | "remove" | "discard", args?: Record<string, any>): boolean;
  /** The frame page's facts and powers (docs/terminal.md), for an app whose config.json permissions include "frame"
   * (saving the scene adds it when the code calls this; installing the scene is the owner's yes), and only while the
   * frame's settings are allowed on its screen: it throws otherwise. "read" is what the page shows, null where there is
   * none (FrameOS 2026.11.8+). */
  frame(op: "read"): FrameOSFrameFacts | null;
  /** What the page's Save sets: a network (wifiSsid, with wifiPassword or "" for an open one or the saved one), rotate
   * (0, 90, 180, 270), renderScale (0 automatic, up to 4), and on an ESP32 the clock ("YYYY-MM-DD HH:MM"). A refusal
   * shows as note in the next "read". */
  frame(
    op: "apply",
    changes: { wifiSsid?: string; wifiPassword?: string; rotate?: number; renderScale?: number; clock?: string }
  ): boolean;
  /** What the page's buttons do: render (every panel drawn again), restart (FrameOS, where actions has it), reboot,
   * scan for the networks in range (in "read" once wifi.scanning is false), and on an ESP32 checkUpdate and
   * installUpdate. */
  frame(op: "action", action: "render" | "restart" | "reboot" | "scan" | "checkUpdate" | "installUpdate"): boolean;
  /** The frame's scenes as it holds them and its control plane's scene AI (docs/code-editor.md), for an app whose
   * config.json permissions include "code" (saving the scene adds it when the code calls this), and only while the
   * frame's settings are allowed on its screen: it throws otherwise. "read" is the host's facts, null without a host
   * (FrameOS 2026.11.11+). */
  code(op: "read"): FrameOSCodeFacts | null;
  /** A scene as the frame holds it (its scenes.json object), or null. */
  code(op: "source", sceneId: string): Record<string, any> | null;
  /** The AI's last scene, or null. */
  code(op: "draft"): Record<string, any> | null;
  /** Asks the plane's AI for a scene: a change to the scene given, else a new one. It runs off the render and this scene
   * renders again when it is done (read().busy, then read().draft). Nothing is saved. */
  code(op: "ask", args: { prompt: string; scene?: Record<string, any> }): boolean;
  /** Puts the scene on the frame (replacing one of its id), shown unless show is false. A save from the frame may not
   * ask for permissions or settings the saved scene did not have (error "needs_owner"). */
  code(op: "save", args: { scene: Record<string, any>; show?: boolean }): boolean;
  /** Forgets the draft and the last error. */
  code(op: "clear"): boolean;
  /** Files between the assets and the computer the frame is shown on: the browser preview has it, a frame never (null
   * there, and before FrameOS 2026.11.14). "read" is what the host can do and the last answer. */
  transfer(op: "read"): FrameOSTransferFacts | null;
  /** Asks the person at the computer for files and puts them into dir ("" the top) of the assets, storage as in the
   * asset calls; a name that is there gets " (2)". It returns at once, and this scene renders again when the files
   * are in (read().done, read().count): list the folder again then. Needs "assets-write" for the frame's folder. */
  transfer(op: "upload", args: { dir?: string; storage?: string }): boolean;
  /** Saves the asset at path to the computer; renders again when it is saved (read().done). */
  transfer(op: "download", args: { path: string; storage?: string }): boolean;
  /** How tall each text is, in pixels, set in className's text classes (font-*, text-*, leading-*) into width, as a
   * <textarea> sets its text: wrapped at spaces, spaces kept, an empty text one line. For a list whose rows are text
   * that wraps (a code editor's lines), measured before they are laid out (FrameOS 2026.11.12+). */
  measureText(texts: string[], options: { className?: string; width: number }): number[];
  /** The size a JSX block comes to when it is laid out width pixels wide (its own width, where its classes say
   * one) and as tall as what is in it: text of several sizes that wraps, a card, a list. For content that has to fit
   * a box: measure it, and make it smaller until it does (FrameOS 2026.12.3+). Nothing is drawn. */
  measure(content: FrameOSElement, options: { width: number }): { width: number; height: number };
  fetchText(url: string): string;
  fetchJson(url: string): any;
  httpRequest(
    url: string,
    options?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      bodyBase64?: string;
      base64?: boolean;
      timeoutMs?: number;
      find?: string;
      findLength?: number;
      findLimit?: number;
      /** Writes a JSON reply's first string field of this name, base64, decoded into an asset (the app's "assets-write"
       * rules) and leaves that field empty in body: a picture an API returns inline (OpenAI's image generation
       * result) never becomes a JS string, which on an ESP32 it would not fit as. The reply says saved, or
       * saveError; a runtime before FrameOS 2026.11.12 ignores the option and returns the body whole. */
      saveBase64Field?: { field: string; path: string };
      /** Puts an asset's bytes, base64, into the body where marker is (a picture uploaded from its file, the same
       * way). With no such asset or marker the request is not sent (FrameOS 2026.11.12+; ignored before). */
      bodyAsset?: { marker: string; path: string };
    }
  ): {
    status: number;
    /** The response's headers, names in lower case, a repeated one joined with ", " (headers["content-range"]:
     * "bytes 0-65535/8388608"). As many as fit 2 KB on an ESP32 (FrameOS 2026.11.12+; undefined before). */
    headers?: Record<string, string>;
    body?: string;
    bodyBase64?: string;
    found?: string[];
    error?: string;
    saved?: { path: string; bytes: number };
    saveError?: string;
  };
  fetchImage(
    url: string,
    options?: {
      headers?: Record<string, string>;
      saveAsset?: { name: string; extension?: string; mode?: "auto" | "always" };
      exif?: boolean;
      // The image's color profile (a .frameos.json sidecar's colors object); null = none, clears the last palette.
      colors?: { [key: string]: any } | null;
      // Keep the picture for later renders (a JSX gallery's photo, drawn again without a download) until
      // frameos.releaseImage(ref) or the interpreter goes; 8 at most, or up to 48 small ones (a grid of
      // thumbnails, no more pixels than eight 480x480 photos). Never the consumer's target. With a size and no room
      // to keep it on the frame, { image: null, error: "no room for the picture within the memory budget" } (no
      // error in the log from FrameOS 2026.12.3): fetch it without keep.
      keep?: boolean;
      // With keep: the size to decode it at, in the canvas's pixel format (a host decodes at the picture's own size).
      width?: number;
      height?: number;
      // With a size, kept or not (FrameOS 2026.12.3+): the picture whole, in its own shape, as small as still covers
      // the size and never enlarged, where keep and a size alone crop it to the size. What frameos.placeImage cuts
      // a moving view from.
      whole?: boolean;
      // With keep and a size: how the picture fills that size ("cover" by default). Without keep (FrameOS 2026.12.3+):
      // how the picture the app returns is placed in the canvas or box it is drawn on, by the app instead of what
      // draws it: cover fills it and crops, contain shows the whole picture with the scene's background beside it,
      // stretch fills it out of shape, center puts it in the middle at its own size (one larger than the canvas is
      // made smaller until it covers it). Cover, contain and stretch are still decoded straight into the canvas,
      // never a second one. A scene that is one app says this; without it such a scene's picture is stretched.
      fit?: "cover" | "contain" | "stretch" | "center";
      // With a fit, without keep: the rectangle of the canvas the picture goes in, [x, y, width, height] in the
      // app's pixels, instead of the whole of it: a photo beside a page, a comic over its caption. The picture is
      // decoded straight into that part of the canvas, and what comes back as image is the canvas itself with the
      // picture there (and the scene's background everywhere else): draw the rest over it with frameos.draw(image,
      // <div className="w-full h-full ...">), which is laid out over the whole canvas, and return image. A second
      // picture with a box of its own goes on the same canvas. A picture that does not come leaves image null and
      // the canvas alone: return the page as JSX then (FrameOS 2026.12.3+; ignored before).
      box?: [number, number, number, number];
      // With a fit, without keep: a picture of the app's own (frameos.picture) to decode into, in the canvas's
      // stead, all of it or its box. What the fit leaves of it stays as it was, so a contained photo in a clear
      // picture is clear beside the photo. image is that picture (the same id), and nothing is fitted into the
      // panel's colors: that is done where it is placed (frameos.placeImage). With frameos.keepImage it is a photo
      // decoded once at the size it is drawn at and drawn again as it is. A photo that is not scaled as it is
      // decoded (a download on a Raspberry Pi, a PNG with clear pixels) comes back as a picture of its own, at its
      // own size, and the app's picture is left as it was: when image.id is not the picture's, place image with
      // frameos.placeImage (FrameOS 2026.12.3+; ignored before).
      into?: FrameOSImageRef;
    }
  ): {
    image: FrameOSImageRef | null;
    width?: number;
    height?: number;
    error?: string;
    savedAs?: string;
    exif?: Record<string, any>;
    exifSummary?: string;
  };
  /**
   * A text's QR code (a URL, "tel:+3212345678") as one SVG path in a box of size modules a side (FrameOS 2026.12.3+):
   * draw <path d={path} fill="#000" /> in an svg whose viewBox is -2 -2 (size + 4) (size + 4), on a light ground,
   * which that viewBox leaves two modules of around the code. Its edges are sharp where a module is a whole number
   * of the panel's pixels: a side of n * (size + 4) / app.frame.scale px. null for a text too long for a code
   * (about 2900 bytes).
   */
  qr(text: string): { size: number; path: string } | null;
  /**
   * A QR code as a picture of this render (FrameOS 2026.12.3+), as the QR Code app made it: whole pixels a module,
   * module of them (4 without a size) or as many as fit a side of size, both in the panel's pixels
   * (app.frame.scale times a .tsx app's); padding modules of quiet zone around it (1); color on background;
   * the three finder patterns rounded by finderRadius, the modules rounded by moduleRadius and spaced by
   * moduleGap, each a percentage. With link the code is the frame's own address in place of the text, with the
   * access key it takes: its control page ("control") or its picture ("image"). The app gets the picture, never
   * that address. keep holds the picture for later renders as fetchImage's keep does. null for a text too long
   * for a code (about 2900 bytes).
   */
  qrImage(
    text: string | null,
    options?: {
      size?: number;
      module?: number;
      padding?: number;
      color?: string;
      background?: string;
      finderRadius?: number;
      moduleRadius?: number;
      moduleGap?: number;
      link?: "control" | "image";
      keep?: boolean;
    }
  ): FrameOSImageRef | null;
  /** Lets a picture fetchImage kept ({ keep: true }) go. False for one that was not kept, or is gone. */
  releaseImage(image: FrameOSImageRef | { image: FrameOSImageRef | null } | null): boolean;
  /** Whether a picture fetchImage or loadAssetImage kept ({ keep: true }) is still kept: the runtime lets an app's
   * older kept pictures go when a new one needs their room, and one that is gone draws nothing (FrameOS 2026.12.3+). */
  hasImage(image: FrameOSImageRef | { image: FrameOSImageRef | null } | null): boolean;
  /** Keeps a picture this render made (frameos.picture's, a fetch's without keep, one drawn into) for later renders,
   * as a fetch with { keep: true } keeps one: nothing is copied, hasImage and releaseImage are its too, and what is
   * drawn into it later stays in it. False where it cannot stay: the canvas of the render, or a large picture on a
   * device short of memory, which is then made again when it is wanted (FrameOS 2026.12.3+). */
  keepImage(image: FrameOSImageRef | { image: FrameOSImageRef | null } | null): boolean;
  /**
   * Draws a picture the app holds into target: a picture of the app's own (frameos.picture, a canvas it made), or
   * the canvas of this render where target is null (FrameOS 2026.12.3+). Without a fit, its rectangle part ([x, y,
   * width, height] in the picture's pixels; the whole picture without one) stretched over the rectangle box of the
   * target (in the app's pixels; all of it without one): nothing is decoded and no second picture is made, so it is
   * what a view that moves over a photo is drawn with, frame after frame. With a
   * fit the picture is placed in the box as the Render Image app places it, at its own size unless the fit scales
   * it: "cover", "contain", "stretch", "center", a corner or a side ("top-left", "top-center", "top-right",
   * "center-left", "center-right", "bottom-left", "bottom-center", "bottom-right") or "tiled", moved by offsetX
   * and offsetY (the panel's pixels), under a blend mode ("normal", "overwrite", "darken", "multiply", "color-burn",
   * "lighten", "screen", "color-dodge", "overlay", "soft-light", "hard-light", "difference", "exclusion", "hue",
   * "saturation", "color", "luminosity", "mask", "inverse-mask", "exclude-mask"). Either way it is fitted into
   * the panel's colors where it landed (autoFit: false leaves it as drawn). What comes back is the target (for null,
   * the canvas of this render, to return or to draw on, as a boxed fetchImage gives it); null where there is no
   * canvas (an event, init()) or no such picture.
   */
  placeImage(
    target: FrameOSCanvasRef | FrameOSImageRef | null,
    image: FrameOSImageRef | { image: FrameOSImageRef | null } | null,
    options?: {
      part?: [number, number, number, number];
      box?: [number, number, number, number];
      fit?: string;
      offsetX?: number;
      offsetY?: number;
      blend?: string;
      autoFit?: boolean;
      // Without a fit: each pixel of the box is the one pixel of the part under its centre, unmixed, so pixel art
      // or a skin's sprites enlarged by a whole number stay sharp blocks (FrameOS 2026.12.7+; smooth before).
      pixelated?: boolean;
    }
  ): FrameOSImageRef | null;
  /**
   * A picture of this render for the app to draw into (frameos.text, clear, fade, draw, placeImage) and place or
   * return (FrameOS 2026.12.3+): width x height in the panel's pixels (as large as the canvas of this render without),
   * filled with color at opacity, clear without a color. It is gone with the render unless it is what the app returns
   * or keeps (frameos.keepImage): a canvas with a key is the one that stays.
   */
  picture(options?: {
    width?: number;
    height?: number;
    color?: string;
    opacity?: number;
  }): FrameOSImageRef | null;
  /**
   * A copy of a picture the app holds, turned about its middle by rotate degrees (in a picture as large as the
   * turned one needs) and made clearer by opacity (0 to 1), as the Rotate image and Opacity apps do (FrameOS
   * 2026.12.3+): the picture copied is left as it was.
   */
  copyImage(image: FrameOSImageRef | { image: FrameOSImageRef | null } | null, options?: {
    rotate?: number;
    opacity?: number;
  }): FrameOSImageRef | null;
  /**
   * The app's canvas called key: a picture it draws into and shows as an img's src. Made and filled with
   * color (white) the first time, or when the size changes; the same picture every render while the interpreter
   * lives (4 at most). Its fresh is true the render it was made: draw your record into it again then.
   */
  canvas(key: string, width: number, height: number, color?: string): FrameOSCanvasRef | null;
  /**
   * With no key: the canvas of this render, for a get() that paints its picture itself (FrameOS 2026.12.3+), with the
   * scene's background in it. Draw into it with frameos.draw, clear, text, placeImage and a fetchImage or
   * loadAssetImage with a box, each in a box of it ([x, y, width, height] in the app's pixels) or over all of it, and
   * return it; or return JSX, which is then drawn over what was painted. A picture placed in it is fitted into the
   * panel's colors where it is placed, and what is drawn beside it (text, a fill) is left as drawn. null where there
   * is no canvas (an event, init()).
   */
  canvas(): FrameOSImageRef | null;
  /**
   * Draws SVG (JSX: <line>, <circle>, <path>, <polyline>, <g>, an <svg viewBox>; or markup) into target, over what is
   * there: a canvas, a picture fetchImage or loadAssetImage returned this render or the app keeps, or the canvas of
   * this render (frameos.canvas()), before the app returns it (FrameOS 2026.12.3+): a caption over a photo, drawn
   * where the photo is, with no second canvas. There JSX in a <div> is a UI, laid out over the whole picture by its
   * classes (a band along the bottom, the caption in it); its handlers do nothing. With a box the content is drawn in
   * that rectangle as it would be in a picture of its size. autoFit (false by default: what is drawn is left as
   * drawn) is the frame's automatic fit of a picture into the panel's colors, over what was drawn.
   */
  draw(
    target: FrameOSCanvasRef | FrameOSImageRef,
    content: FrameOSElement | string,
    options?: {
      box?: [number, number, number, number];
      autoFit?: boolean;
    }
  ): boolean;
  /**
   * Fills target with color (white by default), or the rectangle box of it (FrameOS 2026.12.3+; clear(target, color)
   * as before).
   */
  clear(target: FrameOSCanvasRef | FrameOSImageRef, options?: string | { color?: string; box?: [number, number, number, number] }): boolean;
  /**
   * Makes what is in target, or in the rectangle box of it, clearer: every pixel's opacity multiplied by opacity (0
   * to 1), as the Opacity app does (FrameOS 2026.12.3+).
   */
  fade(target: FrameOSCanvasRef | FrameOSImageRef, options: {
    opacity: number;
    box?: [number, number, number, number];
  }): boolean;
  /**
   * Draws text into target (the canvas of this render, a canvas or picture the app made), or into a box of it, as the Text app
   * does (FrameOS 2026.12.3+): set by its position and vAlign inside its padding, made smaller until it fits
   * (overflow "fit-bounds", the default; "visible" keeps its size), with a line around its letters (borderWidth, 0
   * for none). Its sizes are multiplied by the frame's render scale (the app's pixels in a .tsx app), a canvas of
   * the app's own excepted. richText "basic-caret" reads ^(32,#ff0000,underline) marks in the text.
   * No UI is laid out for it: a label or a caption costs a fraction of what JSX does on an ESP32. For anything a
   * finger presses, or laid out with other things, write JSX.
   */
  text(target: FrameOSCanvasRef | FrameOSImageRef, options: FrameOSTextOptions): boolean;
  /**
   * With the options alone: the text as a picture of this render of its own, cropped to its letters and the line
   * around them (FrameOS 2026.12.3+), set as it would be in a room as large as box (the canvas of this render
   * without one). Place it with placeImage.
   */
  text(options: FrameOSTextOptions): FrameOSImageRef | null;
  /**
   * The cells of a grid over the canvas of this render, or over a box of it, as the Split app cuts them (FrameOS
   * 2026.12.3+): [x, y, width, height] each, row by row, in the app's pixels and each a whole number of the panel's.
   * gap ("10" or "10 20": between columns, between rows) and margin ("10", "10 20" or all four, top first) are
   * multiplied by the frame's render scale; widthRatios and heightRatios ("2 1 1") share the room out. A cell is the
   * box of what is drawn in it. null for a grid that is none.
   */
  splitBox(options: {
    box?: [number, number, number, number];
    rows?: number;
    columns?: number;
    gap?: string | number;
    margin?: string | number;
    widthRatios?: string;
    heightRatios?: string;
  }): [number, number, number, number][] | null;
  /**
   * The app's video called key (FrameOS 2026.11.15+, docs/video.md): show it with <img src={video}> sized by its
   * classes, and the frame due now is drawn, decoded by ffmpeg at the img's size (object-contain by default,
   * object-cover, object-fill; or fit). The scene renders again when the next frame is due, and a frame repaints the
   * video alone. src is a file in the assets (as readAsset takes it, storage too) or an http(s), rtsp(s) URL. Call it
   * every render: options apply at once, a new src starts again from start, loop plays a file from its start again
   * (and opens a stream that ended or failed again, every 10 s while it fails). A Raspberry Pi with ffmpeg plays it (Buildroot images have it); an ESP32
   * and the preview (any wasm runtime) answer state "error". 4 at most; it stops with the interpreter or releaseVideo.
   * Its sound plays with it on the frame's sound output, at the frame's volume times volume (FrameOS 2026.12.7+,
   * docs/audio.md), read from the same download as the picture: muted plays none (a camera wall), and audio in
   * what it returns says whether it is heard. Its sound is a source of the frame's mixer like frameos.audio's, with
   * the same eq, balance, bars and wave, and it plays only while its picture is drawn.
   */
  video(
    key: string,
    options: {
      src: string;
      storage?: string;
      loop?: boolean;
      paused?: boolean;
      /** Where a new src starts, in seconds. */
      start?: number;
      /** Frames a second at most (30 by default, 60 at most): less is less work for the Pi. */
      fps?: number;
      fit?: "contain" | "cover" | "fill";
      /** Its sound's share of the frame's volume, 0 to 1 (1 by default): never louder than the frame. */
      volume?: number;
      /** No sound at all: its sound is not even decoded. */
      muted?: boolean;
      /** A 10-band equalizer with a preamp, Winamp's bands, each -12 to 12 dB: flat when left out. */
      eq?: FrameOSEqualizer | null;
      /** -1 the left alone, 0 both (the default), 1 the right alone. */
      balance?: number;
      /** Asks for its spectrum as heard now: this many bars (up to 75), 0..1, lowest first. */
      bars?: number;
      /** Asks for its wave as heard now: this many samples (up to 576), -1..1, and each channel's peak. */
      wave?: number;
      /** http(s) request headers (an API key). */
      headers?: Record<string, string>;
    }
  ): FrameOSVideoRef;
  /**
   * The app's sound called key, with no picture (FrameOS 2026.12.7+, docs/audio.md): a song, a podcast, a radio
   * stream. src is a file in the assets (as readAsset takes it, storage too) or an http(s) URL; ffmpeg reads it on
   * a Pi, so any format it knows. It plays on the frame's media output at the frame's volume, times the owner's
   * level for it (the frame page's mixer), times volume. It is a source of the frame's mixer, "<scene id>/<key>"
   * (app.frame.sound.sources): with background (the default) it plays on when its scene is switched away from, its
   * window loses the focus or its interpreter goes, until releaseVideo, a new src, its end, its stopAt or Stop on the frame
   * page; background: false pauses it while its scene does not show. Call it every render: options apply at once,
   * a new src starts again from start, the same src goes on where it is. Called with the key alone it is what plays
   * under that key (state "stopped" and id 0 when nothing does): how a scene finds its radio again. eq and
   * balance shape it, bars and wave ask what is heard of it now (cheap enough for every render), meta is what its
   * tags and stream say. seekVideo and releaseVideo take it too. A Raspberry Pi with ffmpeg plays it, an ESP32 with
   * a codec's speaker (MP3 and WAV, docs/audio.md "ESP32"), the browser's preview (2026.12.7+: the page plays an
   * https stream or a file of the preview's assets, whatever the browser decodes, and note says what it cannot do
   * there) and the Android frame's app (2026.12.7+: a file or an http(s) stream, whatever Android decodes); a plane's
   * render answers state "error". 4 at most an app on a Pi, 2 sounds at once on an ESP32.
   */
  audio(
    key: string,
    options?: {
      src?: string;
      storage?: string;
      loop?: boolean;
      paused?: boolean;
      /** Where a new src starts, in seconds. */
      start?: number;
      /** Plays on when its scene does not show, until it is stopped (true by default). */
      background?: boolean;
      /** When it ends, in ms since 1970 (Date.now() + 30 * 60e3): the frame's mixer fades it out over the 2 s before
       * and stops it, whether its scene shows or not. Left out it stays as it is; null or 0 clears it. */
      stopAt?: number | null;
      /** Its share of the frame's volume, 0 to 1 (1 by default): never louder than the frame. */
      volume?: number;
      muted?: boolean;
      /** A 10-band equalizer with a preamp, Winamp's bands, each -12 to 12 dB: flat when left out. */
      eq?: FrameOSEqualizer | null;
      /** -1 the left alone, 0 both (the default), 1 the right alone. */
      balance?: number;
      /** Asks for its spectrum as heard now: this many bars (up to 75), 0..1, lowest first. */
      bars?: number;
      /** Asks for its wave as heard now: this many samples (up to 576), -1..1, and each channel's peak. */
      wave?: number;
      /** http(s) request headers (an API key). */
      headers?: Record<string, string>;
    }
  ): FrameOSAudioRef;
  /** Goes to a time in the video or the sound, in seconds. False when it is not playing. */
  seekVideo(video: FrameOSVideoRef | FrameOSAudioRef, seconds: number): boolean;
  /** Stops the video or the sound now and lets its decoder go. */
  releaseVideo(video: FrameOSVideoRef | FrameOSAudioRef): boolean;
  /**
   * Records from the frame's microphone into a file in its assets (FrameOS 2026.12.7+, docs/audio.md
   * "Recording"): the app's recording called key, started by the first call and going on while the app calls it
   * every render, with the options as they are now (paused holds it). to is the file ("recordings/<key>
   * <date> <time>" when left out), its extension the format's; format "wav" is what every host makes and plays
   * (16-bit PCM on a Pi and in the browser, IMA ADPCM on an ESP32), "opus" and "m4a" a Pi's alone (elsewhere
   * it writes wav and says so in format). It ends with stopRecord, at maxSeconds (300 by default, 3600 at most),
   * when its scene stops showing and when the microphone is turned off: never in the background. While it records
   * the frame draws its recording mark, which no scene covers. bars and wave ask what it hears now, for a meter.
   * Called with the key alone it is the recording of that key. For an app whose config.json permissions include
   * "microphone" (saving the scene adds it when the code calls this); an app without it and a frame with no
   * microphone or with the microphone off answer id 0 and state "error". The browser's preview records from the
   * page's microphone into its own assets, which stay in the browser.
   */
  record(
    key: string,
    options?: {
      to?: string;
      storage?: string;
      format?: "wav" | "opus" | "m4a";
      /** Samples a second, 8000 to 48000 (16000 by default: speech). */
      rate?: number;
      channels?: 1 | 2;
      maxSeconds?: number;
      paused?: boolean;
      bars?: number;
      wave?: number;
    }
  ): FrameOSRecordingRef;
  /** Ends the app's recording called key: the file is whole when this returns, state "done" (FrameOS 2026.12.7+).
   * The ref of a key that is not recording has id 0. */
  stopRecord(key: string): FrameOSRecordingRef;
  /** What a video file or URL holds (ffprobe), without playing it; error when it is no video or cannot be read.
   * In the browser's preview loading is true until it was read, and the scene renders again. */
  videoInfo(
    src: string,
    options?: { storage?: string; headers?: Record<string, string> }
  ): { width?: number; height?: number; duration?: number | null; fps?: number; codec?: string; loading?: boolean; error?: string };
  /**
   * One frame of a video as a picture, at seconds in (0 by default), decoded at width x height (the canvas's size
   * by default, cover by default): a thumbnail, a camera's still, or a very slow movie on e-paper. keep holds it for
   * later renders as fetchImage's keep does. timeout is how many seconds it is waited for (1 to 120; 15 for a URL
   * when not given, FrameOS 2026.12.3+): the render waits that long for a camera that does not answer. whole
   * (FrameOS 2026.12.3+) is the frame at the video's own size, not scaled or cut to a box: a camera's still to place
   * with placeImage (width and height then only bound the decode of a frame far bigger than them). In the browser's
   * preview the first call answers loading: true and no image, and the scene renders again when the frame is in.
   */
  videoFrame(
    src: string,
    options?: {
      at?: number;
      width?: number;
      height?: number;
      fit?: "contain" | "cover" | "fill";
      keep?: boolean;
      timeout?: number;
      whole?: boolean;
      storage?: string;
      headers?: Record<string, string>;
    }
  ): { image: FrameOSImageRef | null; width?: number; height?: number; loading?: boolean; error?: string };
  /**
   * The 8-bit palette mode, to return from get() (FrameOS 2026.11.8+): width x height cells, a byte each, rows top to
   * bottom, each an index into palette (up to 256 0xRRGGBB colors; past its end, black) drawn as a pixelSize square.
   * Written straight into the panel's buffer with no canvas and no JSX, rewriting only the cells whose index or color
   * changed since the last frame: animate the cells, or only the palette (color cycling). width and height default to
   * the frame's size over pixelSize.
   */
  pixels(cells: FrameOSPixelCells, palette: FrameOSPalette, options?: { width?: number; height?: number; pixelSize?: number }): unknown;
  /**
   * Whole typed arrays at a time, at native speed (FrameOS 2026.11.8+): a per-cell pass in one call instead of a
   * loop of bytecodes. Each element is read and stored by its array's kind (Uint8Clamped clamps, other integers
   * wrap, Float32 is a float, a number b is a Float32 too); BigInt, Float16 and Float64 arrays are refused (false).
   * start and end are elements. Check for it (if (frameos.ops)) to run on older FrameOS too.
   */
  ops: {
    /** dst[i] = table[src[i]]: a fade, a palette remap. An index past the table leaves dst[i] as it is. */
    map(dst: FrameOSTypedArray, src: FrameOSTypedArray, table: FrameOSTypedArray, start?: number, end?: number): boolean;
    /** dst[i] = a[i] + b[i], or + b when b is a number. */
    add(dst: FrameOSTypedArray, a: FrameOSTypedArray, b: FrameOSTypedArray | number, start?: number, end?: number): boolean;
    sub(dst: FrameOSTypedArray, a: FrameOSTypedArray, b: FrameOSTypedArray | number, start?: number, end?: number): boolean;
    mul(dst: FrameOSTypedArray, a: FrameOSTypedArray, b: FrameOSTypedArray | number, start?: number, end?: number): boolean;
    /**
     * A 3x3 integer kernel (9 weights, row by row) over a grid width wide, shifted right by shift; the edges are left
     * as they are, so a dst whose edges must hold still holds nothing else (write other values to another array).
     * dst can be src only when the centre alone weighs: it reads cells it has written.
     */
    convolve(dst: FrameOSTypedArray, src: FrameOSTypedArray, width: number, kernel: number[], shift?: number): boolean;
  };
  /** Every file below dir, as paths in the assets folder; with shallow, the folder's own entries, a folder's
   * ending in "/" (FrameOS 2026.11.8+). A storage that cannot be read lists nothing; with strict it is null instead,
   * which an app can tell from an empty folder: a TF card not mounted, a read that failed (FrameOS 2026.11.15+).
   * With storage "files", dir is a folder anywhere on a Raspberry Pi, written whole ("/media/usb/photos"), for an
   * app whose permissions have "files": its files are listed as whole paths, which loadAssetImage takes under the
   * same storage and no other call (FrameOS 2026.12.3+; an ESP32's files are all in its storages, and it lists
   * nothing there). */
  listAssets(
    dir: string | undefined,
    options: { shallow?: boolean; storage?: "assets" | "internal" | "files"; strict: true }
  ): string[] | null;
  listAssets(dir?: string, options?: { shallow?: boolean; storage?: "assets" | "internal" | "files"; strict?: false }): string[];
  assetExists(path: string, options?: { storage?: "assets" | "internal" }): boolean;
  /** The file's size in bytes, -1 when it is not there. With storage "files", a whole path anywhere on a Raspberry
   * Pi, for an app whose permissions have "files", as listAssets lists them there (FrameOS 2026.12.3+). */
  assetSize(path: string, options?: { storage?: "assets" | "internal" | "files" }): number;
  /** The file's bytes as base64, or with text as a string (UTF-8, without the halves of characters a slice cuts at its
   * ends). entry reads that member of a ZIP file instead (an EPUB's chapter, inflated by the frame a window at a
   * time): offset and length are then the member's, and a file that is not a ZIP, or has no such member, is null.
   * A slice over the frame's limit (2 MB on an ESP32) is null: read it in parts with offset and length
   * (entry and text: FrameOS 2026.11.11+). inflate reads the slice as a zlib (or raw deflate) stream and gives what
   * it holds (a PDF's FlateDecode stream; a damaged one is null), and bytes gives any
   * read as a Uint8Array (inflate and bytes: FrameOS 2026.11.14+). */
  readAsset(
    path: string,
    options: { offset?: number; length?: number; inflate?: boolean; bytes: true; entry?: string; storage?: "assets" | "internal" }
  ): Uint8Array | null;
  readAsset(
    path: string,
    options?: { offset?: number; length?: number; text?: boolean; inflate?: boolean; entry?: string; storage?: "assets" | "internal" }
  ): string | null;
  /** Writes the file: data is base64, or with text the string itself, written as UTF-8 (text: FrameOS 2026.11.12+;
   * before, the string is read as base64). */
  writeAsset(path: string, data: string, options?: { text?: boolean }): boolean;
  /** Adds to the end of the file, as writeAsset writes it. */
  appendAsset(path: string, data: string, options?: { text?: boolean }): boolean;
  /** Deletes a file, or a folder when it is empty: false for a folder with anything in it, and never the storage's
   * own folder (folders: FrameOS 2026.11.12+; false before). */
  deleteAsset(path: string, options?: { storage?: "assets" | "internal" }): boolean;
  /** One folder, inside a folder that is there: true when it was made, false when it was there already or refused
   * (a name starting with a dot, one the listing hides, an app without "assets-write") (FrameOS 2026.11.10+). */
  makeAssetFolder(path: string, options?: { storage?: "assets" | "internal" }): boolean;
  /** An image file of the assets folder. With width and height it is decoded at that size (a JPEG scaled as it
   * decodes) and keep holds it for later renders, as fetchImage's options do (FrameOS 2026.11.8+). With neither,
   * the picture an app returns is decoded straight into the canvas it is drawn on where the runtime offers one,
   * as fetchImage's is: a full-screen photo never costs a second canvas (FrameOS 2026.11.12+), and fit places it
   * there as fetchImage's fit does, in a box of the canvas with box (FrameOS 2026.12.3+). With exif the picture
   * that comes back also has the photo's exif and exifSummary, as fetchImage's answer does (FrameOS 2026.12.3+). */
  loadAssetImage(
    path: string,
    options?: {
      keep?: boolean;
      width?: number;
      height?: number;
      /** With a size: the picture whole, in its own shape, as small as still covers the size (a JPEG scaled as it
       * decodes, never enlarged), where a size alone crops it to the size. What placeImage cuts a moving view
       * from (FrameOS 2026.12.3+). */
      whole?: boolean;
      /** With a size, "contain" keeps the picture whole in it where "cover" (the default) crops it. Without one,
       * where the picture goes in the canvas: at its own size in the middle ("center") or at an edge or a corner
       * (FrameOS 2026.12.3+), only the part that shows is decoded. */
      fit?: "cover" | "contain" | "stretch" | "center" | "top-left" | "top-center" | "top-right" | "center-left" | "center-right" | "bottom-left" | "bottom-center" | "bottom-right";
      /** The photo's EXIF with the picture (FrameOS 2026.12.3+). */
      exif?: boolean;
      /** With a fit, without keep: the rectangle of the canvas the picture goes in, as fetchImage's box. What comes
       * back is the canvas with the picture there (FrameOS 2026.12.3+). */
      box?: [number, number, number, number];
      /** With a fit, without keep: a picture of the app's own to decode into, as fetchImage's into. What comes back
       * is that picture, or the photo as a picture of its own where it is not scaled as it is decoded (FrameOS
       * 2026.12.3+). */
      into?: FrameOSImageRef;
      /** A picture inside a ZIP file (an EPUB's illustration or cover), as readAsset's entry (FrameOS 2026.11.11+). */
      entry?: string;
      /** With entry and a size: the colour under the picture's transparent parts (FrameOS 2026.11.11+). */
      background?: string;
      /** A picture at a slice of the file (a PDF's JPEG), decoded at the size asked; with inflate the slice is
       * compressed (FrameOS 2026.11.14+). */
      offset?: number;
      length?: number;
      inflate?: boolean;
      /** With a size: the slice is raw samples instead (a PDF image's), scaled as they come: colors 1 (grey, or
       * indexed with a palette of hex RGB), 3 (RGB) or 4 (CMYK), 1 to 16 bits each, rows padded to a byte, predictor
       * 2 (TIFF) or 10 and up (PNG), invert to read each sample the other way (FrameOS 2026.11.14+). */
      pixels?: { width: number; height: number; colors?: 1 | 3 | 4; bits?: number; predictor?: number; palette?: string; invert?: boolean };
      /** With pixels or offset: another slice of grey samples, the picture's opacity (a PDF's soft mask), put over
       * background (FrameOS 2026.11.14+). */
      mask?: { offset: number; length: number; inflate?: boolean; pixels: { width: number; height: number; bits?: number; predictor?: number; invert?: boolean } };
      /** Which of app.frame.storages the path is in (FrameOS 2026.11.11+), or "files": a whole path anywhere on a
       * Raspberry Pi, as listAssets lists them there (FrameOS 2026.12.3+). */
      storage?: "assets" | "internal" | "files";
    }
  ): (FrameOSImageRef & { exif?: Record<string, any>; exifSummary?: string }) | null;
  openAssetStream(path: string, mode?: "r" | "w" | "a"): FrameOSStreamRef | null;
  createStream(base64: string): FrameOSStreamRef | null;
  /**
   * A GET whose answer is never a string of the app's (FrameOS 2026.12.3+): the body goes into memory or, when it is
   * big, into a file on the frame's card, and the app reads it through the stream: openLines for a feed longer than
   * memory (a calendar of some years), streamRead for its bytes. The stream is the scene's until streamClose: read it
   * again the next render after streamRewind. null for a request that failed, which is logged.
   */
  fetchStream(url: string, options?: { headers?: Record<string, string> }): FrameOSStreamRef | null;
  streamRead(stream: FrameOSStreamRef | number, length: number): string | null;
  streamWrite(stream: FrameOSStreamRef | number, base64: string): boolean;
  streamAtEnd(stream: FrameOSStreamRef | number): boolean;
  streamRewind(stream: FrameOSStreamRef | number): boolean;
  streamClose(stream: FrameOSStreamRef | number): boolean;
  /**
   * Reads text a line at a time without ever holding it whole (FrameOS 2026.11.6+): a string, a stream, or a
   * field whose config.json entry has "capabilities": { "byteIter": {} }, which gets a downloaded body as a stream
   * however large it is. Lines not starting with one of `only` are read past natively and cost nothing. Closed when
   * the call that opened it returns.
   */
  openLines(
    source: FrameOSStreamRef | string,
    options?: {
      /** A line starting with a space or tab continues the one before (iCal, vCard, mail headers). */
      unfold?: boolean;
      /** Strip whitespace off both ends. */
      trim?: boolean;
      /** Keep only the lines starting with one of these. */
      only?: string[];
      /** Bytes; a longer line is cut. 65536 by default. */
      maxLength?: number;
    }
  ): FrameOSStreamRef | null;
  /** The next line of an openLines reader, or null at the end. */
  nextLine(stream: FrameOSStreamRef | number): string | null;
  /** The lines up to the next one starting with stop (which only must keep), joined with newlines, stop left out;
   * null when the text ends first. One call for a whole record, the cheap way through a long feed. */
  nextBlock(stream: FrameOSStreamRef | number, stop: string): string | null;
  /** A time zone's canonical name and its UTC offsets: changes is [start, offset, start, offset, ...] in seconds,
   * empty on a frame without that zone's data (FrameOS 2026.11.6+). */
  timeZone(name: string): { name: string; changes: number[] };
  getSetting(...path: string[]): any;
  setState(key: string, value: FrameOSJson): void;
  /** Keep a value for this node between renders (FrameOS 2026.10.13+). null forgets it. */
  remember(key: string, value: FrameOSJson): boolean;
  recall(key: string): FrameOSJson | undefined;
};

/** A binary string (each char a byte, 0-255) as base64; throws for a char above 255 (FrameOS 2026.11.12+). */
declare function btoa(data: string): string;
/** base64 as a binary string, whitespace ignored, the padding optional; throws for anything else (FrameOS 2026.11.12+). */
declare function atob(data: string): string;
/** A string's UTF-8 bytes: new TextEncoder().encode("ü") (FrameOS 2026.11.12+). */
interface TextEncoder {
  readonly encoding: string;
  encode(input?: string): Uint8Array;
}
declare var TextEncoder: { prototype: TextEncoder; new (): TextEncoder };
/** UTF-8 bytes as a string, U+FFFD for what is not UTF-8, a leading BOM dropped; UTF-8 only: another label
 * ("latin1") throws a RangeError (FrameOS 2026.11.12+). */
interface TextDecoder {
  readonly encoding: string;
  decode(input?: ArrayBuffer | ArrayBufferView | null): string;
}
/** Ignored: a frame's TextDecoder is never fatal and always drops a BOM. */
interface TextDecoderOptions {
  fatal?: boolean;
  ignoreBOM?: boolean;
}
declare var TextDecoder: { prototype: TextDecoder; new (label?: string, options?: TextDecoderOptions): TextDecoder };

/** console.log and friends log like frameos.log; warn says so; error goes to the error log (FrameOS 2026.10.16+). */
declare const console: {
  log(...args: any[]): void;
  info(...args: any[]): void;
  debug(...args: any[]): void;
  warn(...args: any[]): void;
  error(...args: any[]): void;
};
```

Where a call or key works when that is not every frame (elsewhere it answers as its comment above says), and
the permission it takes in config.json's `permissions` (saving the scene fills that list from the code: see
"Assets and permissions"); `settings` is the namespace in its `settings` list.

| call or key | works on | permission |
|---|---|---|
| `frameos.accelerometer()` | ESP32 |  |
| `frameos.climate()` | ESP32 |  |
| `frameos.tone()` | Pi, ESP32, preview |  |
| `frameos.storeAction()` | all | `store` |
| `frameos.frame()` | all | `frame` |
| `frameos.code()` | all | `code` |
| `frameos.transfer()` | preview |  |
| `frameos.video()` | Pi |  |
| `frameos.audio()` | Pi, ESP32, preview |  |
| `frameos.seekVideo()` | Pi, preview |  |
| `frameos.releaseVideo()` | Pi, preview |  |
| `frameos.record()` | Pi, ESP32, preview | `microphone` |
| `frameos.stopRecord()` | Pi, ESP32, preview | `microphone` |
| `frameos.videoInfo()` | Pi |  |
| `frameos.videoFrame()` | Pi |  |
| `frameos.listAssets()` | all | `assets` |
| `frameos.assetExists()` | all | `assets` |
| `frameos.assetSize()` | all | `assets` |
| `frameos.readAsset()` | all | `assets` |
| `frameos.writeAsset()` | all | `assets-write` |
| `frameos.appendAsset()` | all | `assets-write` |
| `frameos.deleteAsset()` | all | `assets-write` |
| `frameos.makeAssetFolder()` | all | `assets-write` |
| `frameos.loadAssetImage()` | all | `assets` |
| `frameos.openAssetStream()` | all | `assets` |
| `frameos.getSetting()` | all | `settings` |
| `app.frame.batteryPercent` | ESP32 |  |
| `app.frame.batteryCharging` | ESP32 |  |
| `app.frame.wifiRssi` | ESP32 |  |
| `app.frame.dimmed` | ESP32 |  |
| `app.frame.accelerometer` | ESP32 |  |
| `app.frame.climate` | ESP32 |  |
| `app.frame.tone` | Pi, ESP32, preview |  |
| `app.frame.sound` | Pi, ESP32, preview |  |
<!-- END GENERATED: js-api -->

## Checklist

- `settings.execution` is `"interpreted"`, and one `render` event node starts
  one straight render flow (or the scene is one app: `app` names an entry of
  its `apps`, and it has no nodes).
- Every app keyword exists, every `config` key is one of its fields, and
  every select value is one of its options.
- `node` fields are edges from `field/<name>`, never config.
- Every code node argument is declared in `codeArgs` and fed by an edge.
- Images go only into image fields; nothing keeps an image in state.
- Time formats in code nodes use `{hour/2}`-style tokens.
- A JS app whose node feeds a field is a `data` app exporting `get`; one whose
  node sits in a flow, after any event node, is a `logic` app exporting `run`.
- A JS app keeps what must outlast a render with `frameos.remember` (private)
  or `frameos.setState` (shared), never in a module variable.
- A JS app keeps nothing on `globalThis` and changes no built-in: the scene's
  other apps and its code nodes share them.
- A drawing is JSX from an `app.tsx` app, never SVG markup built as a
  string; its `<svg>` uses only the supported tags, and gradients use
  `userSpaceOnUse`.
- Sizes come from the frame, not from constants.
- On a round panel (`context.round`) what matters stays inside the circle,
  and on glass with rounded corners (`context.cornerRadius`) out of them.
- Nothing big is embedded as an object literal or kept alive between renders.
