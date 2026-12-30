# Scene events

The spec of the scene event layer: what an event is, which ones exist, who may
send them and what a host does with one. Three files, one job each:

| File | What it is |
|---|---|
| [`events-contract.json`](events-contract.json) | The contract: every built-in event, machine-readable. **The source of truth.** |
| this file | The rules that do not fit in a table. |
| [`event-fixtures.json`](event-fixtures.json) | The conformance corpus. Add a case there first; a runner that disagrees is the bug. |

This file describes the tree as it is. Everything under [The model](#the-model) is one dispatcher,
`frameos/src/frameos/event_loop.nim` and the C its rules are in
(`frameos/src/frameos/dispatch/fos_dispatch.c`, [where a rule
lives](#where-a-rule-lives)), which the Linux runner, the ESP32 runtime
and the wasm preview all compile; what is left that differs per host is in
[Known host differences](#known-host-differences).

## Changing an event

1. Edit `docs/events-contract.json`.
2. `python3 frameos/tools/generate_events_contract.py` — it validates the
   contract and rewrites every table below. `--check` fails when one is stale;
   the backend test suite runs it (`test_esp32_events_contract.py`).
3. Add or change a case in `docs/event-fixtures.json`, and run the runners.

Never edit a generated file, and never add an event name to a list of your
own: if the contract cannot answer the question you are asking, add a column.

| Generated file | Read by |
|---|---|
| `frameos/src/frameos/events_gen.nim` | Every Nim host (Linux, ESP32, wasm), through `frameos/events.nim` |
| `embedded/esp32/main/fos_events_gen.h` | The ESP32's C edge, `main/fos_events.c` |
| `frontend/src/utils/eventsContract.gen.ts` | The shared SPA, through `utils/eventsContract.ts`; both Monaco declaration files |
| `frontend/schema/events.json` | The editor's node catalog, the legacy compiled-scene codegen, the AI context |
| `frameos/wasm/src/events.gen.ts` | The `frameos-wasm` npm package |
| `cloud/apps/auth-web/src/lib/events-contract.gen.ts` | The cloud's frame event route and schedule validator |
| `backend/app/utils/events_contract_gen.py` | The self-hosted backend |

| Runner of the fixtures | Covers |
|---|---|
| `frameos/src/frameos/tests/test_event_fixtures.nim` | `origins`, `log`, `sequences` — the code all three hosts compile |
| `frameos/src/frameos/tests/test_event_loop.nim` | `dispatcher` — the shared dispatcher around the real interpreter: queueing, origins, the command/event split, the render rule |
| `embedded/esp32/main/tests/test_fos_events.c` (via `backend/app/tasks/tests/test_esp32_events_contract.py`) | `origins`, against the firmware's C table |
| `backend/app/utils/tests/test_events_contract.py` | `origins`, against the backend's choice of credential |
| `cloud/apps/auth-web/src/test/events-contract.test.ts` | `cloudEventRoute`, and `origins` for the schedule validator |
| `cloud/apps/auth-web/src/test/shared-spa/events-contract.test.ts` | The SPA and the `frameos-wasm` package against the contract |

## The model

An **event** is a name and a JSON object payload, delivered to the frame's
**current scene**. Every `event` node in that scene whose keyword is the name,
and whose filter passes, runs. There is no "handled": all matching listeners
run. A scene node (an embedded child scene) sees an event only when the
parent's flow for that same event walks through it — in practice, `render`.

A name that is not in the contract is a **custom event**: a scene declares it
in `customEvents`, and every host delivers it by name like any other. Custom
event names are at most 63 characters (`customEvents.maxNameLength`; the ESP32
keeps a schedule's event name in 64 bytes).

### The envelope and the dispatcher

What travels is an **envelope**: `{name, payload, target?, origin, seq, tMono}`.
`origin` is who is saying it, and it is set by the producer's own entry point —
the HTTP route, the scheduler, the hub client, the driver boundary, a dispatch
node — never read from the payload. `sendEvent(event, payload, origin)` has no
default: a new producer has to say who it is.

One dispatcher per runtime takes envelopes off a queue and, for each:

1. asks the allow-list (below) — a refused event is logged as `event:refused
   {name, origin, reason}` and goes nowhere;
2. logs it by the contract's `log` policy, with its origin;
3. routes it. A **device command** becomes a `RuntimeCommand` for the host and
   is never delivered to a scene. `render` is a request for a render pass.
   `setCurrentScene` asks the host to select a scene, `sceneSwitcher` to
   select the scene switcher and `sceneSettings` the scene's settings (or,
   while one shows, the scene it was opened from: [the scene
   switcher](scene-switcher.md), [the scene settings](scene-settings.md)).
   `turnOn` / `turnOff` ask
   the host for display power, and then the scene hears them. Everything else
   is delivered to the scene.
4. when the queue is empty, applies the render rule (`renderAfter`, below):
   at most one render request per drain.

The host supplies `EventHost` — request a render, select a scene, display
power, a runtime command, and how to reach a scene instance — and nothing else.
There are two hosts, not three: the Linux runner (`runner.nim`: many scenes, a
thread of its own), and `frameos/single_scene_host.nim` for a runtime that
holds one scene on one task, which the ESP32 and the preview share — they
supply who owns a scene switch, what a device command does there and where a
log line goes.
On Linux the other threads reach the runner's dispatcher through the bounded
`eventChannel`; what is sent on the runner thread itself (a scene's dispatch)
goes straight into the queue. The ESP32 and the preview have one task and no
channel. On the ESP32 the firmware owns rendering, scene selection and the
device commands, so its C edge (`main/fos_events.c`, one function for HTTP,
schedule, cloud, console and buttons) asks the same allow-list and does those
itself — without waiting for the runtime lock a 90-second render holds — and
hands everything else to the dispatcher.

The queue has two lanes: **input** (what a person did, arriving in bursts from
a driver) waits behind everything else, so a reboot or a scene switch is never
stuck behind a drag. Within a lane, order of arrival. A full lane drops the
newest event and counts it (`events:dropped`).

#### Where a rule lives

The dispatcher is two files, and every host compiles both.

`frameos/src/frameos/dispatch/fos_dispatch.c` has the rules that go by an
event's name (its number in the contract, `EventId`), its origin and plain
numbers: the two lanes and their order, what a full lane drops and what a
`pointerUp` may push out, which queued event a newer one replaces
(`coalesce: latest`), what a caller that waits for an event hears of it,
which events a render dispatched, the one render a drain owes, a key or a
touch on a [dark](#input) or a [locked](buttons.md) screen, and the pulls
from the top that add up to [safe mode](scene-layouts.md). It reads no JSON,
keeps its state in one struct and allocates nothing: a queued event is a
small header the Nim envelope begins with, and what a rule needs of a payload
(a key's label, a pointer's id) it asks for by field number. A new rule of
that kind is a case there.

`event_loop.nim` has what reads a payload or asks the host: the routing of
step 3, the allow-list's refusal and the log lines, the [event
maps](#event-map-what-a-button-does), the built-in scenes, scene selection,
and delivery to a scene under its names. A rule about what a payload says,
or about a scene, goes there.

Both are held to the `dispatcher` cases of the fixtures by
`test_event_loop.nim`; `test_event_loop_threads.nim` sends from four threads
while the loop's own delivers. The loop belongs to one thread: an event
waiting in a lane is a reference the lane holds, never a second thread's.

**Filters** are string equality on top-level payload keys: an event node's
`data.config` maps a payload key to the text it must equal (`{"pin": "6"}`
matches the integer 6). An event no listener's filter lets through is reported
once as `runEvent:noListenerMatched`, without its payload. A `button` listener
from before `data.config` keeps its `data.label` filter. Old names and old
spellings never stop working: store scenes are versioned and immutable.

### Classes

| Class | Events | Meaning |
|---|---|---|
| `lifecycle` | `init`, `open`, `render`, `close` | The host tells a scene where it is in its life. |
| `input` | `pointerMove`, `pointerDown`, `pointerUp`, `pointerCancel`, `wheel`, `tap`, `doubleTap`, `longPress`, `swipe`, `keyDown`, `keyUp`, `textInput`, `gpio`, `button` — and the old names `mouseMove`, `mouseDown`, `mouseUp` | Something a person did. `device` says with what: `keyboard`, `pointer`, `button`. See [Input](#input). |
| `scene-command` | `setSceneState`, `setCurrentScene`, `sceneSwitcher`, `sceneSettings`, `turnOn`, `turnOff`, `toggleScreen` | Asks the host to do something for the scene; a scene may dispatch it. |
| `device-command` | `metrics`, `reload`, `restart`, `reboot`, `uploadScenes` | Asks the runtime to do something to the device. Never delivered to a scene, never offered by the editor. |

### Lifecycle

`init` — once per scene instance, after its apps exist, before anything else;
the payload is the scene's state. `open {sceneId}` — every time the scene
becomes the current one: at boot, on a switch, on a switch *back*. `render` —
zero or more times. `close` — when the frame switches away; no payload. State
an `init` listener sets is on the scene's first frame.

### Origins

Every event has an **origin** — who is saying it — and the contract's
`origins` is an **allow-list**: an origin that is not listed may not emit the
event. A new origin starts with nothing.

| Origin | Who |
|---|---|
| `driver` | An input driver on the frame, or a thin client's buttons relayed with its render pull |
| `preview` | The browser preview's canvas and buttons |
| `scene` | A scene's own `dispatch` node |
| `schedule` | A schedule entry firing on the frame |
| `http:write` | The frame's HTTP API with the frame access key (or `public` access) |
| `http:admin` | The frame's HTTP API with an admin session or the `serverApiKey` — the backend |
| `cloud` | FrameOS Cloud, through a hub verb (`cloud.verb` names it) |
| `system` | The runtime itself |
| `eventMap` | The frame's or an installed scene's [event map](#event-map-what-a-button-does) replacing an event it matched: the owner's configuration, never a key or a request itself |
| `panel` | The frame page of the settings on the frame's own screen ([scene-settings.md](scene-settings.md#the-frame-page)): a person at the frame pressing Render again, Restart FrameOS or Reboot. Only those three |

The allow-list is asked by the dispatcher, of every envelope, whatever its
origin. An edge that can answer sooner asks the same question for a better
answer than a log line: the frame's HTTP routes (a 401; the backend picks its
credential by the same list), a dispatch node (`interpreter:dispatch:ignored`
with its node id), the scheduler, the hub client's `scene_event`, the cloud's
event route and schedule validator. What it comes to:

- The frame access key is printed on the frame's QR code. It may pick a scene;
  it may not `reload`, `restart`, `reboot` or `uploadScenes`. Nor may it reach
  them by way of the screen: its key and pointer events are for scenes, so
  while a scene runs on an event from `http:write` the frame offers no page
  (`frame_settings_hooks.nim`: the frame page's three hooks are nil for that
  run, as when the control plane turned the page off, for the frame page and
  for an app with `frameos.frame` alike, and so are the code host behind
  `frameos.code` and the store's actions behind `frameos.storeAction`), and
  the scene settings take no input from it at all. What an app runs later,
  after an `await`, is outside that run. Opening them, as switching a scene, it may. Over the
  frame's HTTP API the key also reads neither the scene JSON
  (`GET /getUploadedScenes`) nor the value of a field marked `secret`
  (`/state`, `/states`, the control page): those take an admin session or the
  backend's `serverApiKey`.
- A scene is untrusted code (anyone's store scene). Same four. And the same
  bound on the screen: a scene may open the frame page or another scene, but
  input it makes up (a pointer, a key, a button, a `uiAction`) is not somebody
  at the frame, so a scene that runs on it finds no page offered and the scene
  settings take none of it.
- A schedule is data nobody validated. It may switch, render, power, reload
  and reboot; it may not `uploadScenes`.
- The lifecycle events are the host's to say, at the moment they are true.
  Nobody else may emit `init`, `open` or `close` (an admin session may, as a
  debugging tool).
- The cloud sends what has a hub verb (`cloud.verb`). `scene_event {name,
  payload}` is the generic one: `button`, `setSceneState` and custom events
  ride on it. Keys, pointers and gestures have none: the route answers 404
  `unsupported_event`. `cloud.since` is the FrameOS version whose frames know
  the verb; an older frame gets `cloud.before` where there is one.

**Custom events** may always be sent by the scene itself, the frame's drivers,
its HTTP API and the preview (`customEvents.origins`). A **schedule** or the
**cloud** may fire one only at a scene that says so — `origins` on the event's
declaration:

```json
"customEvents": [{"name": "nextPage", "origins": ["schedule", "cloud"]}]
```

A custom event can also be named by voice (docs/voice-chat.md, "Voice
actions"): the origin `voice` may always send one, and the control plane
offers the scene's custom events to what was said by what their declaration
says of them — `description` (what it does), `aliases` (other ways to say
it, at most 12) and `voice`: `match` (the default: offered when it has a
description or aliases), `fallback` (what everything said goes to when
nothing else on the screen matches; one per scene) or `never`. The frame
ignores these keys. Sent by voice, the payload is `{text, at}`:

```json
"customEvents": [{"name": "voiceMemo", "description": "Save what was said as a voice memo",
                  "aliases": ["take a note"], "voice": "fallback"}]
```

**`uiAction`** does to an element of a JSX UI what a finger would, by its
place in the tree rather than a position: `{target: "<node>:<key>", do:
"tap" | "type" | "set" | "scroll", text?, submit?, by?}`, `target` as the
voice key's screen digest lists it (`frameos/voice_screen.nim`). It is the
UI layer's (`ui/events.nim` `uiAction` reads the target, `fos_ui_act` in
`ui/fos_ui_events.c` does it, reached through `runEventInner` like a tap),
from `voice`, the preview, the HTTP API and the scene itself.

Which origins can be opted into is `customEvents.declarableOrigins`. The edges
that cannot see the scene (the scheduler, the hub verb, a control plane's
schedule validator) let such an event through, and the dispatcher asks the
scene that is showing: an undeclared one is `event:refused` with `reason:
"undeclared"`.

A refused event is dropped and logged (`event:refused`,
`interpreter:dispatch:ignored` with `reason: "runtimeVerb"`,
`scheduler:refused` / `schedule:refused`), or answered 401/404 on HTTP.

The lists for input events are still wide: a schedule or a scene may say
`button`, because scenes in the wild use that to reuse a handler. Narrowing
one is a line in the contract and a fixture. `gpio` is as wide, less the
cloud, which has no verb for it. The browser preview (`preview`) says what a
frame's drivers say: pointers, the wheel, keys, button edges.

### Payloads, units and the wire

`payload` lists each field with its type and, where a number means something,
its `unit`. `catalog: false` keeps a field out of the editor's filter and
dispatch forms; `filter: "more"` keeps it in the catalog but folded in the
event node ("More filters") until a filter is set, so a `button` node shows
its role and action and not the pin, the label, the hold time and the wake
flag. A unit whose values are a list the contract keeps (`button-role`,
`button-action`, `gpio-action`, `swipe-direction`, `pointer-type`) reaches the
editor as the field's `options`: a select, never a free text. A listener with
no filter on a field hears every value of it.

- **Pointer position.** Every pointer event a scene hears carries `x`, `y` in
  **scene pixels**, rotation and flip applied. On the wire — driver → host,
  preview → host, `POST /event/pointerMove` — both axes run **0..32767**
  across the panel (`pointer.wireMax`), whatever the device reports. The host
  converts, and a payload without a position is at the pointer's last one.
- `setSceneState {state, render}` — `state` is applied to the scene's public
  state; `render: true` asks for a render afterwards. In the editor its
  dispatch form is the scene's own fields (`sceneState: "payload"`).
- `setCurrentScene {sceneId, direction, state}` — one that names the scene
  already showing applies `state` and renders, without a switch. `direction`
  (`next` / `prev`) instead of a `sceneId` walks the frame's scenes as the
  scene list shows them, wrapping around: category by category (System first,
  then by name, the ones with none last), and within a category, or where no
  scene has one, in the control plane's order (a pushed set first, then the
  deployed scenes it does not name). Up to 2026.12.8 it was that order alone.
  The dispatcher resolves it (`walkedTo`) from the host's `sceneOrder` and
  `sceneCategory` on every host, so a frame with one scene switches nowhere and
  anything else is refused (`reason: "direction"`). While the scene switcher
  shows, a direction walks from the scene it was opened from.
- `sceneSwitcher {}` — shows the scene switcher (`system/sceneSwitcher`, the
  contract's `scenes.switcher`; [scene-switcher.md](scene-switcher.md)): the
  dispatcher selects it with `state.from`, the scene showing, and while it
  shows selects that scene again, so one binding opens and closes it, and the
  settings' binding closes it too. Over the settings it is the list, the
  scene behind staying behind. Opened
  by name (`setCurrentScene` to it) it knows no scene it came from, and goes
  back to the list's first. `{home: true}` ("go home" by voice) opens a
  layout's own home on its first page. `{stay: true}` (a Home key) never goes back:
  over the settings it is the list, and while the list shows it does nothing.
  The switcher is built into every runtime and is in no scene list; nothing
  persists it.
- `sceneSettings {}` — shows the scene's settings (`system/sceneSettings`,
  `scenes.settings`; [scene-settings.md](scene-settings.md)): as the
  switcher, with `state.from`, and with that scene's public fields and their
  values (`state.fields`, `state.values`), read before the switch. While it
  shows it goes back without saving; its Save is a `setCurrentScene` back
  with the values as `state`. Over the switcher it goes back to the scene
  as well, but `{page: "frame"}` (and `{page: "layout"}`, the frame page on
  its Layout) opens there, and going back from settings
  opened there is the switcher again. Where built-in
  scenes stay open as windows (a desktop), each scene's settings are an
  instance of their own, `scenes.settingsWindow` and the scene's id, and
  `{page: "frame"}` is the one window of the plain id
  ([scene-settings.md](scene-settings.md) "In a window").
- `back {}` and `forward {}` — go back and go forward, as a phone's back
  gesture: delivered to the scene showing, which decides what that is (the
  photo or the page before or after), and never a scene switch; a scene
  that does not listen for them stays as it is. Every touch preset binds them
  to the swipes in from the left and the right edge, so changing the scene
  on a touch screen is the switcher's (up from the bottom). The switcher
  moves its highlight a screenful on or back on them, its list scrolling
  with it (wrapping around at the ends); the scene settings take `back`
  as Cancel, a field's keyboard going away first. So on every scene: while
  a JSX field of the scene showing, or of its layout, has the keyboard (or
  a `<select>` its list, a link its code), `back` puts that away and goes
  no further, the scene and the layout hearing nothing of it
  (`interpreter.runEvent`, [`jsx-ui.md`](jsx-ui.md) "Fields and the
  keyboard").
- The input payloads are under [Input](#input).

### Input

What a person did reaches a scene through one piece of the dispatcher,
`frameos/src/frameos/input_state.nim`, on every host: it keeps where each
pointer is and what it holds, the one cursor a mouse moves, which modifier
keys are down, what a key means under the frame's keyboard layout, and which
GPIO buttons are held — and out of that makes the events below, so a driver,
the preview or an HTTP request has to say only what it saw. Input is delivered
to a scene **only under the names it listens for**; its payload is built at
delivery, so a scene with no pointer listeners costs nothing per motion
report.

**Aliases.** `mouseMove`, `mouseDown` and `mouseUp` are the old names of
`pointerMove`, `pointerDown` and `pointerUp` (`aliasOf` in the contract). A
listener on an old name keeps hearing it, with the old, smaller payload
(`mouseDown {button}`); a listener on the new name hears the new one. Both may
listen, each hears its own. An old name arriving on the wire (a 2026.9.21
preview bundle, a `POST /event/mouseMove`) is the new event. Aliases are
forever: store scenes are versioned and immutable. The editor offers the new
names.

**Pointer.** `pointerMove {x, y, pointerId, pointerType, buttons}` on every
motion report (`coalesce: latest`, per pointer). A move that replaced queued
ones (they came while the scene was busy: a render, a slow handler) carries
where those were in `points`, `[x, y, x, y, ...]` oldest first, in the units
of `x` and `y`, at most 64 of them (past that every other one goes, the newest
stays); a move that replaced none has no `points`. So a scene that draws a
stroke keeps every point of it however long the frame took, as a browser's
`getCoalescedEvents()` does: the ESP32's touch queue keeps them per finger
(`fos_touch_passed_t`, `fos_touch.c`), the dispatcher's input lane per pointer
(`event_loop.enqueue`, and the Linux drivers' structs in `enqueueInput`), and
the browser preview sends the moves it held for an animation frame and the
browser's coalesced ones (`frameos/wasm/src/pointer.ts`). On an ESP32 the pointer is
a touch panel (the reTerminal Sticky's GT911, `embedded/esp32/main/fos_touch.c`):
the firmware queues the glass's reports as `pointerDown` / `pointerMove` /
`pointerUp` on the wire (`pointerType: "touch"`, `pointerId` 1 + the
controller's track id; a finger's arrival is a `pointerMove` to where it
landed, then its `pointerDown`, as the Linux evdev translator sends it) and the render task hands them to this dispatcher
between passes, so a touch made during a render arrives as a tap when the
runtime is free. Its `pointerDown` and `pointerUp` carry `atMs`, when the
glass reported them, on the clock of a button's `atMs` (below), and the
gestures are timed from those, never from the delivery; a scene's
`pointerDown`, `pointerMove` and `pointerUp` pass it on (one that came with
none says when the frame took it), so a box let go glides by how fast the
finger went, not by how fast its reports came (`ui/fos_ui_glide.h`: a flick
delivered in one go after a render read as no speed, cloud-w and the
SenseCAP, 2026-12-02); the render task
hands the glass's reports over before it ticks the dispatcher. Before
2026-10-26 a press whose `active:` style started a 1 s render had its release
delivered after it, and the tap was a `longPress`. `pointerDown` / `pointerUp`
add `button`: 0 left (and a touch, a pen tip), 1 right, 2 middle, 3 side,
4 extra, 5 forward, 6 back, 7 task; `buttons` is the mask of what is held
(`1 << button`). A modifier key held on a keyboard (Linux, the preview)
adds `shift`, `ctrl`, `alt` or `meta` as true to a `pointerDown` and its
`tap` (a JSX field's shift+click, docs/jsx-ui.md); a preview, whose keys
carry their own flags, holds them by the modifier keys' own downs and ups.
`pointerId` 0 is the one mouse cursor; a finger or a pen
keeps an id while it is down (`pointerType`: `mouse`, `touch`, `pen`). Two
fingers are two pointers. `pointerCancel {x, y, pointerId, pointerType}` is a
pointer that was down and is lost without a release: the input lane overflowed
between a down and its up, the device went away, the kernel dropped events. A
scene holding a drag lets go. `wheel {deltaX, deltaY, x, y}` is in notches,
a trackpad's fractions of one included; `deltaY` is positive scrolling down. A
JSX UI scrolls the box under the pointer about three lines a notch, routed
through a layout like the pointer (a window behind's box too, without bringing
it forward), and the box around it when that one is at its end.

**The cursor.** A relative mouse reports motion only, so the dispatcher owns
its position — in scene pixels, so it moves along the picture's axes on a
rotated frame — clamps it to the picture, and emits `pointerMove` for pointer
0. One count of the mouse is as many scene pixels as the showing scene's
render scale (`InputState.cursorScale`, docs/jsx-ui.md "Scale"): a UI laid
out at half the panel and stretched is crossed as fast as an unscaled one, a
fraction of a pixel carried to the next move. It starts at the centre and
follows every pointer (a mouse picked up after a touch continues from where
the finger was). On a Linux frame with a screen
that shows a write the moment it is made (the framebuffer family: HDMI, DPI,
the HyperPixels; `cursorPanelDevice`) the runner draws it as a classic
desktop's software cursor: a pixel-art arrow (`frameos/cursor_sprite.nim`,
bigger in whole steps from a 1080-pixel short side) straight into
`/dev/fb0` over the frame already there, the pixels under it kept and written
back before the next push (`frameos/cursor_panel.nim`, under the loading
mark's lock; docs/realtime-rendering.md "The mouse cursor"). A move writes
the cursor's old rectangle and its new one: no scene runs, nothing is pushed,
and the cursor is never in the canvas, the stored frame (`GET /image`,
snapshots) or the driver's copy of the panel. An ESP32 with an RGB LCD (the
SenseCAP Indicator) draws the same sprite for a Bluetooth mouse: the loading
mark's task on core 0 puts it over the buffer on the glass, and the driver
puts it away before a picture is presented (`fos_lcd_st7701s_cursor`,
`embedded_runtime.syncCursor`); on any other ESP32 panel a mouse clicks
where its cursor is without one drawn. Its shape is what the JSX UI
under it asks for with a `cursor-*` class (docs/jsx-ui.md "The mouse
cursor"; a window's frame its resize arrows), the arrow elsewhere, asked
again after every move and every render. It shows for `CursorHideMs`
(5 s) after a mouse last moved it, and goes when a finger or a pen touches
the screen or the mouse is unplugged; a touch-only frame never shows one,
and neither does e-paper or an upload target.

**Gestures.** Made by the dispatcher from a pointer's primary button, with the
contract's `gestures` numbers, so every host agrees: `tap {x, y, pointerId,
pointerType}` — down and up within `tapSlopPx` and `tapMs`; `doubleTap` — a
second tap within `doubleTapMs` of the first, in the same place (the first
tap is delivered too); `longPress {…, durationMs}` — held `longPressMs`
(half a second, as on a phone: the keyboard's accents come up then; a key's
long press stays a second, `buttons.longPressMs`; `tapMs` is the same half
second, so a press that did not move is one or the other)
without moving, delivered while it is still held where the host ticks the
dispatcher (the Linux runner and the preview do; the ESP32 asleep in a render
does not, and delivers it on release), and then no `tap`; `swipe {direction,
x, y, startX, startY, …}` — down and up at least `swipeMinPx` apart, in one of
`left` / `right` / `up` / `down`; `pinch {scale, x, y, startX, startY,
pointerId, pointerType}` — two pointers down together (the second went down
while the first was held; a third is no part of it) that moved, made when the
first of them lifts: `scale` is their distance then over their distance when
the second went down (below 1 drawn together, above 1 spread), `startX` /
`startY` the point between them then and `x` / `y` the point between them
now, `pointerId` the finger that lifted. Neither finger makes a `tap`,
`longPress` or `swipe` of its own once they are a pinch, nor a `longPress`
while both are down; a pair that did not move is two taps as before, and one
whose finger is cancelled is no pinch. Before 2026.11.10 two fingers were two
swipes the opposite ways, and a scene that takes a drag whole (`swipe`, as
e-paper and a frame rendered on its plane must: the board sends a touch to
its plane only once every finger is off the glass) could not zoom (the Map
scene on a reTerminal E1003). Gestures render `if-state-changed`, like a
button; the raw pointer events never do.

**A UI's timer, `uiTimer`.** The runtime's own (`internal` in the contract:
from `system` alone, neither listened for nor dispatched by a scene). The
dispatcher's tick sends it to the scene showing when one of its JSX UIs has
a timer due (`ui/events.nim` `uiTimerDue`): the keyboard on the screen's
light on a key just typed going out, backspace held erasing again
([jsx-ui.md](jsx-ui.md) "Fields and the keyboard"). Its UI handles it and
asks for the render; a host that ticks only while input is held ticks while
one is pending too (`uiTimersPending`).

**Edge swipes.** A touch or pen press within `gestures.edgePx` of an edge of
the screen (on a screen at least four of those across) is held back from the
scene until it shows what it is. On a round screen (the HyperPixel 2.1"
Round shows, and its glass reads, only the circle inside its square:
`frameos/src/frameos/panel_shape.nim`) the edge is the rim, named for the
quarter of the circle the press is in. Moved quickly and far away from that
edge — `edgeSwipePercent` of the screen across it (the height for the top and
bottom, the width for the sides; never less than `swipeMinPx`), more away than
along it, within `edgeSwipeMs` of going down — it is an `edgeSwipe {edge, direction, x, y, startX,
startY, …}` (`edge` where it began, `direction` the way it went) and the
frame's: the scene hears no `pointerDown`, `pointerMove`, `pointerUp` or
gesture of that touch, so the slider it began on stays where it was, and
the frame's event map can make it something of the frame's whatever the
scene draws (the SenseCAP Indicator's, the reTerminal E1003's and the Sticky's presets: in
from the left edge `back`, from the right `forward`, up from the bottom the
scene switcher, down from the top the frame's settings). Lifted, held
for a `longPress`, moved along the edge, or still short of the distance
when `edgeSwipeMs` has passed, it is the scene's after all: its `pointerDown`
goes out then, late, and the rest as it comes, so a button at the edge still
works and a stroke drawn slowly near the top of a drawing scene (or a tile
pushed down in a game) stays the scene's instead of opening the settings
(the reTerminal E1003, 2026-11-30). The time is the glass's: an ESP32 stamps
every report it queues (`atMs`, a move's too), so a quick swipe read after a
render is still quick; a move with no stamp after a down with one (an older
firmware's) is not held to the time. A
mouse is never held, and neither is a press on the keyboard on the screen
(a JSX field's, [`jsx-ui.md`](jsx-ui.md) "Fields and the keyboard"), whose
outer keys reach the edges: it is a key, its `pointerDown` delivered at once,
and its `tap` comes however far the finger rolled on the glass, as long as
it lifts on the keyboard (a finger at the very edge of the glass wanders
further than `tapSlopPx` as it lands and lifts). The host says where the
keyboard is (`EventHost.keyboardAt`, from `ui/events.nim`).

**The screen lock.** `screenLock` locks the frame, and unlocks it: while
locked, a key, a touch, a swipe or a motion at the frame (origin `driver` or
`system`) reaches nothing but the frame-map rule that makes `screenLock`
again. The scene sleeps under the lock's picture: what its own code asks for
(origin `scene`) draws nothing, and the host draws one picture, the scene it
was locked on faded toward white or the payload's `scene`, with the unlocking
keys marked as `icons` says, and sleeps until the unlock, a deep sleep
included on an ESP32 that takes one
(docs/buttons.md "The screen lock").

**The light.** `toggleLight` is a device command only an event map (or the
console) says: an e-paper's front light goes off, and on again at the level it
had (docs/buttons.md "The light"). Nothing is drawn and no scene hears of it;
a host with no light logs it as unsupported.

**The volume.** `volumeUp`, `volumeDown`, `setVolume` and `toggleMute` are
device commands that change the frame's one volume and mute
(docs/audio.md "Commands"): from a frame-map rule, a schedule, the HTTP API,
the frame page or the system, never from a scene, whose sound is a share of
the frame's. No preset binds them; a frame-map rule that does takes its key
from every scene. A plane sets `volume` and `muted` as settings instead.

**Display power.** `turnOn` and `turnOff` ask the host to switch the panel
(a schedule has both, "Display off" and "Display on": two entries are a dark
night, offered where the display's driver switches it),
and `toggleScreen` switches it to what it is not; the dispatcher keeps which
(`displayOn`), and the scene hears the `turnOn` or `turnOff` it became. A
press on a dark screen turns it back on and goes nowhere else: its down, its
up and whatever gesture it makes never reach the scene, since nobody could
see what they were pressing. A swipe in from an edge too, whose down was held
back until it was a swipe: it wakes the screen and opens nothing. And a key
pressed at the frame (origin `driver`): its down wakes the screen, and its up,
its press, its hold and any pair it makes go nowhere, so the Screen key does
not turn the screen straight off again and a key held opens no scene list in
the dark. The dispatcher keeps eight such keys and twelve such touches until
they lift, as many as the input state follows; one more takes the place of the
oldest, whose release never came. A press sent from outside (the API, Home Assistant) acts as before.
A screen dimmed because nobody used the frame (an ESP32's `dim_after_seconds`,
[idle-power.md](idle-power.md)) is the same for a press at the frame: the host
says it dimmed (`EventLoop.dimmed`) and lights the glass at the press, which
goes nowhere else, the rest of it included, with no `turnOn` (the screen is on);
anything else goes on as before (an accelerometer's motion lights no glass), and
the host says when the glass is lit again. Its picture may be a minute old
(`dim_render_seconds`). The same holds for a press on the voice chat's
answer drawn across the bottom of an ESP32's panel: the touch driver keeps
that finger from the dispatcher and the answer comes off
([voice-chat.md](voice-chat.md) "Taking the notice off").

From outside (a script, Home Assistant's `rest_command`), they are a POST to
the frame's own server with its access key as a bearer (where to find the key:
[local-api.md](local-api.md)):

```
curl -X POST -H 'Authorization: Bearer <accessKey>' \
  -H 'Content-Type: application/json' -d '{}' \
  http://<frame>:8787/event/turnOff          # turnOn, toggleScreen
```

On a Raspberry Pi with an HDMI monitor (the `framebuffer` device) the driver
runs both switches every time: `vcgencmd display_power` and the
`/sys/class/graphics/fb0/blank` blank. Under KMS (the Pi 5, Raspberry Pi OS
since Bookworm) the blank is a DPMS off and cuts the signal; on the legacy
firmware stack (FrameOS's Buildroot images for the Pi 0–4) it does only with
`hdmi_blanking=1` in `config.txt`, which the driver's setup (`frameos
setup`, run by every deploy and on first boot) adds on a host that has one. Without it the output turns black and the monitor
keeps its backlight on (#661).

**JSX UIs.** A JS app's UI (`docs/jsx-ui.md` "Events") is hit-tested in
the interpreter before the scene's event nodes hear the event: `tap`,
`doubleTap`, `longPress`, `swipe` (the element it began on), `pointerDown`,
`pointerUp` and `pointerMove` run the innermost element's handler, and `pointerMove` / `pointerDown` /
`pointerUp` move its `hover:` and `active:` classes. A press is captured:
the element that took a `pointerDown` (an `onPointerDown` or `onPointerMove`)
gets that `pointerId`'s moves and release until it lifts. Either one
dispatches `render` (origin `scene`). A scene listens for those events while a UI in it has elements
that want them, so a scene with neither still costs nothing per motion
report.

**Keyboard.** `keyDown {code, key, repeat, shift, ctrl, alt, meta,
linuxCode?}` and `keyUp` (no `repeat`). `code` is the physical key as the W3C
`KeyboardEvent.code` (`KeyA`, `ArrowLeft`, `Numpad1`) — layout-independent,
and what a browser produces for free; the contract's `keyboard.codes` maps the
Linux `KEY_*` number to it, and `linuxCode` keeps that number when a driver
sent one. `key` is what the key means: a named key (`Enter`, `Shift`,
`AltGraph`; `keyboard.named`) or the character it types under the frame's
keyboard layout (`keyboard.layouts`, the `keyboardLayout` frame setting: `a`,
`A`, `ä`, `@`), shift, caps lock and AltGr applied; `Unidentified` for a key
the tables do not know (a gamepad button). Auto-repeat is a `keyDown` with
`repeat: true`. `textInput {text}` follows every `keyDown` that types a
character (no Ctrl / Meta / left-Alt chord) — made by the dispatcher when it
mapped the key itself, sent by a browser preview from its own key. Dead keys
and compose are not supported. On a Linux frame the evdev driver **grabs**
keyboards (`EVIOCGRAB`) while the runtime runs, so the console never sees a
key meant for a scene, Ctrl+Alt+Del included, and lets go when it stops;
`inputSettings.grabKeyboard` (default on) turns that off. Keyboards and
pointers plugged in after boot are found (inotify on `/dev/input`).

**Buttons.** Two events; `action` says which of each.

- **`gpio {pin, label, role, action, durationMs?, wake?, atMs?, level?}`:
  `down` and `up`.** What the line did, delivered the moment the driver
  reports it: `down` on the press, `up` on the release with `durationMs`. For
  a scene that wants the key itself: a counter that counts every tap,
  hold-to-show.
- **`button {pin, label, role, action, durationMs?, wake?, atMs?}`:
  `press`, `doublePress`, `triplePress`, `longPress`.** What the person meant,
  and each press is exactly one of them. `press` is a short press, the moment
  it is over (its `up`, with its `durationMs`): two quick presses are two
  presses (the calculator's same digit twice, two steps of `next`), and
  nothing waits for a second one (since 2026.11.16,
  `buttons.pressAtUpSince`; before it every press waited out
  `buttons.doublePressMs`, 350 ms). **`doublePress` only where a rule binds
  one**: a key a rule of the frame's or the showing scene's event map names a
  `doublePress` (or `triplePress`) of waits `doublePressMs` after its `up`
  for a second down, which is the `doublePress`; the pair is that and nothing
  more (no `press`, no `longPress`), and a third down starts over. No default
  map binds one (docs/buttons.md). `longPress` is a press held
  `buttons.longPressMs` (1000), the moment it has been (below), once; a long
  press is not also a `press`.
- **`triplePress`, only where a rule binds one** (since 2026.11.15,
  `buttons.triplePressSince`). A key that a rule of the frame's event map or
  of the showing scene's names a `triplePress` of (`match.action`, and the
  rule fits the key: `InputState.bound`, asked by `event_loop.nim`)
  holds its pair back: its second down is no `doublePress` yet. A third down
  within `doublePressMs` (350) of the second `up` is the `triplePress`, at
  once, and nothing more (no `press`, no `doublePress`, no `longPress`; a
  fourth down starts over). When that window closes with no third down, the
  pair is the `doublePress`, 350 ms after the second release; a second press
  held at least `longPressMs` is the `doublePress` at its `up`, since no
  third follows a hold. So binding three presses of a key costs that key's
  double press 350 ms, and every other key is as fast as before: a key no
  rule binds three times makes no `triplePress` and its third down starts
  over. A scene cannot ask for one itself (a filter on an event node is not
  a rule); a scene's map can. On the ESP32 the button task reads the
  frame's map for those keys (`fos_voice_binding_triple_labels`) only to
  sound the third down.

A tap is therefore `gpio` `down`, then `gpio` `up` with the `button`
`press`; a double tap of a key a rule binds twice `down`, `up`, `down` with a
`doublePress`, `up`; three taps of a
key bound three times `down`, `up`, `down`, `up`, `down` with a
`triplePress`, `up`; a 2.2 s hold
`down`, a `longPress` (`durationMs` 1000) the moment it has been held
`longPressMs`, while the key is still down, then `up` (`durationMs` 2200) and
nothing more. **A held key acts when holding it longer would change
nothing** (the owner's rule, 2026-11-26), so nobody guesses whether they held
it long enough: the dispatcher's tick makes the long press, and every host
ticks while a key is down (the ESP32's idle wait every 50 ms, a Pi's loop
every 20 ms, the preview's worker). A host busy the whole hold (an ESP32 in a
refresh) delivers it with the `up` it reached, before that `up`; a key the
frame takes at the hold (the voice key) has its long press left to its `up`. **A `button`
listener with no `action` filter hears every press, double press, triple
press and long press**, once each: a scene that reacts to a button listens for `button` and
branches on `action` if it cares; one that must count every tap listens for
`gpio` `down`. Producers until 2026.10.16 sent their edges as `button` (with
`level`, as the action `down` / `up`, and before that named `press` /
`release`, when `press` was the down edge itself, `release` the up,
`longPress` came while the key was held and `repeat` every second after); the
dispatcher still takes such a `button` as the `gpio` edge it is. Until
2026.10.16 a `button` listener with no `action` filter heard `press` only.

**A JSX UI takes the buttons as keys** (docs/jsx-ui.md "Keys"): a `press`
of a `next` key is Tab, of `prev` Shift+Tab, of `primary` (and `refresh`)
Enter and of `back` / `menu` Escape (a `doublePress` or `triplePress`, where a
rule binds one, twice or three times), over the elements its UI and its
layout's have to press, unless the scene's own code took it first (an event
node for `button`, or a JS app whose `onEvent` returned `true` for it). **A
scene with nothing to press and no ear for buttons hears a `next` press as
`forward` and a `prev` press as `back`** (origin `system`): the same as the
edge swipes, so a photo scene written for swipes works with keys as it is
(docs/buttons.md: next and prev move across what is on the screen, forward and
back through the scene's own pages, and with nothing on the screen to move
across they are one). A long press is never a key.

**A key's role** (`buttons.roles`; docs/buttons.md) is what a scene matches
on, never its silkscreen label: every hardware preset states its keys'
(`EMBEDDED_BOARD_KEYS`; an ESP32's button task sends it with every edge,
`fos_board_key_role`), and `buttons.roleByLabel` is the default for a key
with none. **A key whose place is a direction turns with the frame**: it is
configured as `left`, `right`, `up` or `down` (where it sits on the board
unrotated) and delivered as `next` when that points to the right or the
bottom of the picture as the frame shows it, else `prev`, through the same
rotation and flip a touch goes through (`input_state.nim` `facing`): a
reTerminal turned upside down has its next key on the right. A scene never
hears a direction as a role.

**Two keys held together are the Back key** on a frame whose event map binds
a `back` press by role and not by a label (a board with no Back key of its
own: the default maps do, `docs/buttons.md`; where no rule would hear it, a
game keeps both keys). The second key down while the first is held (and not
yet long-pressed) makes the two one key: `button {pin: -1, label:
"LEFT+RIGHT", role: "back"}` (both labels, alphabetical), a `press` when the
first of them comes up, or a `longPress` once the second has been held
`longPressMs`; neither key makes a `button` of its own, and their `gpio`
edges are delivered as ever. On an ESP32 a voice key held with another key is
no voice hold (`fos_voice_hold.c`).

Each event has its sound on an ESP32 with a buzzer, at the instant it
happens: a click on `down`, a lower one on every `up`, a higher click
for the second `down` of a `doublePress` (of a key the frame's map binds
twice; any other key's quick second press clicks as a first), and one an octave over the press
for the third `down` of a `triplePress` (a key the frame's map binds three
times; one only a scene's map binds clicks as a first press). While a key is held a short falling pair sounds once, at
`longPressMs`: the moment the scene's `longPress` comes; nothing more while
it stays down, which would talk over what the long press started (a scene
loading's chirp). A `press` adds no sound: its clicks were the down and the up
(`embedded/esp32/README.md`, "Button beep"). On e-paper a press on the glass
that something takes clicks the same way, unless the frame's `touch_beep` is off.
An `edgeSwipe` there is four quick clicks, the moment the finger has gone far
enough to be one.

`atMs` is when the driver saw the edge, in milliseconds on the frame's
monotonic clock (the one the dispatcher's tick reads: `CLOCK_MONOTONIC` on
Linux, `esp_timer` on the ESP32), on `down` and `up` and passed on to the
`press`, `doublePress` and `triplePress` they make. Every rule is timed from
it: the hold from the `down`'s `atMs` to the `up`'s, the double-press window
between an `up` and the next `down` (and the triple-press window, the same
350 ms, between the second `up` and a third `down`), and the layer advances to an edge's time before the
edge applies, never to the moment it was delivered. An ESP32 drains its button
queue only between render passes, so a tap made during a 30 s refresh used to
arrive as a 30 s hold; now it is a tap, two taps in that time a
`doublePress`, and a hold through the refresh a `longPress` with the hold it
had. A `press` needs a tick to be delivered, so the hosts tick while a key is
down or a tap is in its window: the ESP32 waits in 50 ms slices then, and
does not deep-sleep until the decision is delivered; the preview ticks every
50 ms.

Debounce is kept to contact bounce, 30 ms on both kinds of frame: the ESP32
takes the first change as the edge and ignores changes for 30 ms after it, a
Pi asks lgpio for 30 ms of steady level. Until 2026.10.16 they waited 80 ms and
100 ms, which lost quick taps and the second tap of a quick double.

**Thin clients.** A board that renders nothing itself (the Pico,
`embedded/pico`) has no dispatcher: its scene runs in the backend's wasm
runtime, a fresh process per render pull. So the board keeps its edges, each
with its `atMs` on the board's clock, and once every press they belong to is
decided (no key down, no tap or pair inside its window: the ESP32's rule,
shared in `fos_button_timing.c`, which waits out the window after every
quick pair, since a rule it cannot see may bind a third press) sends them as the body of its next pull, `POST
/api/frames/{id}/embedded/render`. The runtime delivers them as the
`driver`'s, every `atMs` moved onto its own clock (`frameos/relayed_input.nim`),
so the same `press`, `doublePress`, `triplePress` and `longPress` come out of them before the
render, and the backend writes what the scene heard into the frame's log. The
Inky Frame's five buttons have no GPIO of their own (a shift register reads
them): they are pin `-1`, labelled `A` to `E`.

An ESP32 rendered on the server (`render_mode: remote`,
`docs/server-rendering.md` "Keys, touch and the schedule") relays more than
edges: whatever its producers would have handed its own scene, each with its
origin (`driver`, `schedule`, `http:write`, `http:admin`), as `{"nowMs",
"events": [{origin, name, payload}]}`. The same export delivers them, every
payload's `atMs` moved the same way, each from its own origin, so the
allow-list and the event maps decide as they would have on the board.

What a control plane sends a thin client for its scene (a custom event, a
`button` said over HTTP: what the contract's `cloud` column carries as
`scene_event`) waits the same way: the backend holds it, asks the board to
pull (a push to a Pico, a `render` command on an ESP32-C3's queue), and the
pull runs it in the scene, from `http:admin`, before the render
(`frameos_wasm_control_event`, which takes `http:admin` or `cloud` and
nothing else, so the origin rules above still decide). A board asleep on
battery gets it on its next wake.

A `button` that is not an edge (no `level`, and an `action` other than `down`
/ `up`) is someone saying a button was pressed: HTTP, the cloud, a schedule,
a scene. It moved no line and has nothing to time, so it is delivered as said,
no `action` meaning `press`. A `gpio` that names no edge is dropped. `role` is what the button means:
`buttons.roles` (`primary` Action, `next`, `prev`, `back`, `menu` Home,
`screen`; `left`, `right`, `up`, `down` configured and delivered as `next` or
`prev`; `secondary` and `refresh` older names for `primary`). A store scene
filters on `role: "next"` instead of a silkscreen label: a frame configures
one per button (`gpioButtons[].role`; a hardware preset states every key's,
an ESP32's button task sends it), and `buttons.roleByLabel` is the default for
a button without one (`A` primary, `B` prev, `C` next, `D` back, `E` menu,
`BOOT` primary, `AI` primary, `KEY1` prev, `KEY2` primary, `KEY3` next, `LEFT`
left, `RIGHT` right, `OK` primary, `HOME` menu, `EXIT` back, `PWR` screen,
…). `wake:
true` marks the `down` that booted an ESP32 out of deep sleep, and the
`press`, `doublePress`, `triplePress` or `longPress` it becomes: that press is a press like
any other, so holding the key that woke the frame is a long press and a quick
second tap a second press (a double press where a rule binds one). An ESP32 cannot see its keys while it boots (0.75
s on an E1002), so the button task's first look decides the stamps: a key still down
began at the reset (`atMs` 0) and its hold counts from there; a key already up
was a tap, its `down` and `up` stamped when first seen, which opens the
double-press window then. A second tap made and let go entirely during the
boot is not seen. `level` is the line on an edge (0 down: the line is pulled
up). A key is its `pin` and its `label`: on a frame a pin's label never
changes, and the preview's buttons, which have no pin (-1), are held, timed
and double-pressed each on its own. `claimed: true` on an `up` is a key the
frame took for a gesture of its own — the voice key held starts the voice
chat on an ESP32 (`docs/voice-chat.md`) — and the button layer makes nothing
of that press: the `down` and the `up` were
delivered as every edge is, but no `press` or `longPress` follows and no
double-press window opens.

**Privacy.** Key events are logged by name only (`log: name-only`), never with
what was typed; pointer events not at all.

**Hosts.** Pointer and keyboard events are described for every host. The
ESP32 has buttons, on some boards a touch panel, and, with `set bluetooth 1`
on an S3, Bluetooth LE keyboards and mice (`embedded/esp32/main/fos_bt.c`:
HID over GATT, "Just Works" pairing with a device picked from those found
(`bt pair`, then `bt connect <address>`, or the frame page), bonds in NVS; off by
default, and not a Bluetooth-qualified product: `embedded/esp32/README.md`
"Qualification and licences"). A Linux frame pairs Bluetooth keyboards and
mice on the same frame page through BlueZ (`frameos/bluetooth_linux.nim`,
docs/scene-settings.md "The frame page"); the kernel makes each an input
device and the evdev driver reads it like a USB one. The ESP32 compiles
the whole input state but the Linux driver struct: a key
arrives as `keyDown` / `keyUp` with its Linux number (`linuxCode`, from the
HID usage) and the dispatcher's keyboard tables name it under the frame's
layout (the firmware ships `us` alone; a frame's own is its `keyboard.json`,
`frameos/keyboard_tables.nim`) and make its `textInput`; the mouse is
pointer 0, its motion `movementX` / `movementY` on a `pointerMove`, its
wheels `wheel`. The contract's generated lookups are
procs, never inline iterators (an iterator's loop body is copied per `yield`;
with eighty payload keys that was 20 KB of flash in the interpreter). The
preview forwards the browser's pointer, wheel and keyboard from the focused
canvas (`frameos/wasm/src/pointer.ts`, kept twice with
`frontend/src/utils/previewPointer.ts`); a bundle from before input v2 says so
(`ready` without `inputEvents`) and gets the old mouse events and no keys.
Every finger on the canvas is its own pointer, as on a touch panel: the
canvas's `touch-action` is `pan-y` (one finger's vertical swipe scrolls the
page) and while two or more touches are down the page holds back their
default, so a pinch reaches the scene instead of zooming the page (before
2026-11-16 `pinch-zoom` let the browser take it and cancel both pointers).

**The driver boundary.** The Linux evdev driver sends input as a small C
struct (`DriverInputEvent`, `frameos/driver_abi.nim`) through a value
channel — nothing allocated on the way, nothing a second thread could hold —
and a driver `.so` through the optional `frameos_driver_set_input_hook`
symbol; a `.so` from before it keeps sending the old JSON events, which are
aliases. `drivers/evdev/translate.nim` is the pure translator (kernel
`input_event`s in, structs out; multitouch protocol B, pens, wheels, repeats)
and `tests/test_translate.nim` its evtest dumps; `tests/test_input_state.nim`
is the dispatcher's half.

**Input as values on every host** (docs/greenfield.md step 2.4–2.5). What a
device of the frame made reaches the dispatcher as an `InputEvent`
(`frameos/input_event.nim`): the contract's id (`EventId`, generated, the
same numbers as the firmware's `fos_event_id_t`), flags, numbers, a label
and a role, and a move's `trail` of the positions coalesced into it. A Linux
driver's struct becomes one (`inputFromDriver`); the ESP32's touch panel,
keys and Bluetooth keyboard and mouse hand over a `fos_input_t`
(`frameos_nim.h`, pinned on both sides by its size) through
`fos_events_dispatch_input` (`main/fos_events.c`), which asks the contract's
allow-list by the id and, on the render task, passes the struct to the Nim
dispatcher as it is (`frameos_nim_send_input`). It rides the input lane as
values (`EventEnvelope.input`, every envelope carrying its `id`), is coalesced
there (moves of one pointer, their trails joined; a relative mouse's counts
added) and reaches `input_state.applyInput`, which makes the scene's JSON
only when a listener exists. Its JSON is written in one place, `fos_input.c`
(host-tested against the producers' old text, `tests/test_fos_input.c`), and
only where the event leaves the render task: relayed to the plane that
renders the frame, or queued for the render task from another one. What a
request, a schedule, a scene or the preview says stays JSON and goes through
`applyNamedInput`; `tests/test_input_state.nim` pins the two roads to the
same deliveries. A new input device builds an `InputEvent` (or a
`fos_input_t`), never a payload text.

**Scenes to try it with:** `repo/scenes/samples/Touch test` and
`Keyboard test` (also `e2e/scenes/inputTouch.json` and `inputKeyboard.json`,
which the snapshot harness drives with their `e2eEvents`).

### Policy columns

- **`log`** — what the frame log says when a host drains the event. `full`:
  name and payload (`event_log.nim`), less the values of the fields a scene
  marks `secret`, which are `[redacted]`. So is every value of a `state` for a
  scene whose fields the host does not hold (an ESP32's other scenes are on
  flash), and the scenes of an `uploadScenes` are their ids and names. A line
  that says a payload anywhere else goes through `loggedPayload`. `name-only`: keys — the log is stored by the control plane
  and may be sent to the cloud, so from the moment a scene has a text field
  anything else makes the frame a keylogger. `none`: pointer events, one per
  motion report.
- **`coalesce`** — `latest`: consecutive queued events of this name collapse
  to the newest (`pointerMove`, per pointer; a relative mouse's counts add
  up), and the first other event behind them is kept in order. A full input
  lane drops the newest event — except a `pointerUp` or `pointerCancel`, which
  evicts a queued move instead, and when there is none, what is down gets a
  `pointerCancel` at the next drain.
- **`renderAfter`** — whether the frame renders once the event is handled,
  decided by the dispatcher when its queue is empty: `never` (pointer events: a
  frame does not render because a finger moved — a scene that wants a picture
  dispatches `render`), `always`, or `if-state-changed` (a handler changed the
  scene's state). One exception, because without it a slideshow would never
  stop refreshing: an event dispatched **from inside a render** (or an `init`,
  `open` or `close`), and whatever its handlers dispatch in turn, is the scene
  talking to itself and does not render by changing state. It renders by
  dispatching `render`. State an app keeps to itself is not scene state: say
  `render` for that too.
- **`hosts`** — whether a host produces or handles the event at all. Pointer
  and keyboard events are described for every host, the ESP32's included
  (its glass and its Bluetooth keyboards and mice).
- **`aliasOf`** — an old name of another event; **`synthesized`** — made by
  the dispatcher out of other events (a tap, a textInput). See [Input](#input).
- **`wildcard`** — `false` keeps a listenable event out of an app's `"*"` (the
  app's own `init` and `render`). See [Apps that subscribe](#apps-that-subscribe).
- **`schedule`** — the Schedule panel offers the event, under this label.
  `endsRuntime`: the runtime does not survive it, so the scheduler persists
  the minute it fired in, or it would fire again after the restart.

### Dispatch from a scene

What a handler dispatches is **queued**: it is delivered after the run that
dispatched it, never inside it — on every host. A run may dispatch 64 events;
the first one over is logged (`reason: "dispatchBudget"`), the rest are
dropped. `render` dispatched while handling `render` is ignored
(`reason: "renderSelfDispatch"`). A scene whose handler re-dispatches its own
event never empties the queue, so one drain delivers at most 32 events and
hands back with the rest still queued: the render loop (or the host's one task)
gets its turn, and nothing is dropped.

### Apps that subscribe

A JS app hears events without an event node by naming them in its
`config.json`, and exporting `onEvent`:

```json
{ "name": "Status bar", "category": "data", "events": ["button", "myEvent"] }
```

```tsx
export function onEvent(app, context) {
  if (context.event === "button") frameos.setState("presses", (app.state.presses || 0) + 1)
  return true // draw this scene again
}
```

- Names are contract events or the scene's custom events. `"*"` is every event
  a scene can listen for, except what comes at the rate of a moving finger
  (`coalesce: latest`: `pointerMove`, its old name `mouseMove`, `uiTimer`), an
  old name for another event (`aliasOf`), and the app's own `init` and `render`
  (`wildcard: false`). A name written next to `"*"` is heard as well, once:
  `["*", "pointerMove"]` asks for the motion too. `render` and `init` as names
  are ignored: those are `get()` and `init()`.
- It is a declaration because the dispatcher asks whether anyone listens before
  it builds an input event's payload, on every motion report, and no JavaScript
  runs for that (`interpreter.sceneListensTo`, `EventHost.sceneListens`).
- `onEvent(app, context)` has what `get` has; `context.event` is the name and
  `context.payload` what it carries. Returning `true` asks for a render of the
  app's own scene, as a JSX handler's run does, even when its interval says
  otherwise. The contract's `renderAfter` applies either way.
- A layout's app gets keys, buttons and custom events after the scene it wraps,
  and pointer events first, in the layout's coordinates (`docs/scene-layouts.md`).
- A frame older than 2026.11 ignores `events`. Nothing else differs.

### Apps that send

`frameos.dispatch(event, payload)` is the `dispatch` node for code: from a JSX
handler, `onEvent` or `run`. It goes through the node's own door
(`dispatchFromScene` in `js_runtime/app_runtime.nim`), so the origin is `scene`
and the same three things stop it: a `render` asked for during a render, an event
the contract's `origins` do not give a scene (`reboot`, `uploadScenes`), and the
run's dispatch budget. Each is logged as `interpreter:dispatch:ignored`. The
payload is the event's own shape: `setSceneState` takes `{state: {...}}`.

### Event map: what a button does

A frame has the keys it has (a reTerminal's LEFT, RIGHT and REFRESH) and a
scene listens for the ones its author had (`label: "A"`, `role: "next"`). An
**event map** is a list of rules the control plane writes and the dispatcher
applies on every host (`frameos/src/frameos/event_map.nim`, from
`event_loop.nim`), right before a scene is asked whether it listens, so it
holds for a key the driver saw, a `button` said over HTTP or by the cloud, and
the preview alike. There are two, applied in this order:

- **The frame's** (frame.json `eventMap`; `event_map` on the wire, the
  backend's frame column and the cloud's `set_settings` key; the Settings
  panel's "Button actions"): what a button does on this frame, whatever scene
  is showing. Every hardware preset's comes from one function of its keys'
  roles, its glass and its microphone (docs/buttons.md: the arrows held walk
  the scenes, the Action key held talks or opens the scene list, Back
  pressed is `back` and held the scene list, two keys together are Back on a
  board without one, no double or triple press), generated into the
  firmware's and the SPA's tables, and the owner may add, change or clear it.
  A frame never given one runs its device's: every HyperPixel
  (`pimoroni.hyperpixel*`), HDMI screen (`framebuffer`, `hdmi.*`; a mouse makes no edge swipe) and an Android frame (`android.frame`) takes an edge swipe in from the left as `back`,
  from the right as `forward`, up from the bottom as the scene switcher and
  down from the top as the frame's settings, and every Inky Impression's A to
  D are the standard's (`frameos/device_event_map.nim`, applied when
  frame.json has
  no `eventMap`; the backend leaves the key out until the owner saves one,
  and its admin-API deploy sends it as `null`, which takes the key out of
  the frame's frame.json (`[]` there would turn the swipes off), the frame
  API reports it as `null`, and the cloud sees it in what the frame
  reports). An empty list is a choice and stays empty. It needs no scene: it
  is checked before the scene is looked up, and it holds on a scene that
  could not start (an app the runtime does not have, a split's panel scene
  that is gone, an init that throws), so a held key or a swipe still opens
  the scene list there (Linux runs an error scene in its place, the ESP32
  and the preview leave it unbuilt: `single_scene_host.buildForInput`), and
  a held arrow walks on from it to the scene after it or before it in the
  frame's order (the host names the scene it shows, `EventHost.showing`,
  where it has no instance to ask).
- **The installed scene's** (`eventMap` next to `nodes` in what a frame
  receives; the backend keeps it on the installed entry of `frame.scenes`, the
  cloud on the assignment row): how one installed copy of a scene is told that
  a press of REFRESH is its A. It belongs to the installed scene, not to the
  scene: the editor never writes it, and an update of the scene to a newer
  version leaves it alone. "Map buttons" in an installed scene's menu writes
  it.

The rule shape is one, for every event:

```json
"eventMap": [
  {"event": "button", "match": {"label": "REFRESH", "action": "press"},
   "as": {"label": "A", "role": "primary"}},
  {"event": "button", "match": {"label": "LEFT", "action": "longPress"},
   "emit": "setCurrentScene", "as": {"direction": "prev"}}
]
```

An event of the rule's `event` whose payload carries every `match` value
(compared in string form, as an event node's filters are) matches; within a
map the first matching rule wins, and a payload no rule matches goes on as it
came. A rule does one of two things:

- **Without `emit` it rewrites**: the event is delivered under its own name
  with `as` written over its payload, action included when the rule names
  one. Only what `as` names changes: a rule that sets `label` and not `role`
  leaves the key's role in the payload, so "Map buttons" writes every field
  the target listener filters on. A frame-level rewrite holds for every scene
  (and the scene's own map still applies after it).
- **With `emit` it replaces**: the event `emit` names is queued with `as` as
  its whole payload, from the origin `eventMap`, and the matched event goes no
  further — the scene never hears the press, not even a `button` listener
  with no filter. That is how "Button actions" binds a key to the frame
  (`setCurrentScene {direction}`, `sceneSwitcher`, `sceneSettings`, `back`,
  `forward`, `render`, `turnOn`,
  `turnOff` — offered only where the display's driver powers the panel, see
  the host table below — `setSceneState`; a touch screen's rows are its edges'
  swipes too, `edgeSwipe {edge}`), and an installed scene's rule may do the
  same (a double press of REFRESH is this scene's page 2). "Show scene" is
  `setCurrentScene {sceneId, state}`: the scene picked, and the values of its
  public fields set under the row (`state`, left out when none is: a field
  left alone keeps the scene's own), applied to that scene's public state as
  a schedule entry's are. On an ESP32 the whole map is compact JSON in a 1 KB
  slot (`FOS_EVENT_MAP_LEN`), twelve rules at most (eight before 2026.11.15,
  which the cloud keeps to for an older board), and those settings are what fills it: the
  section says so before a longer one is saved, which the cloud's frame
  refuses and a backend's ignores. The emitted event is a normal
  envelope: the allow-list is asked of `eventMap` like any origin, and what the
  map emits is never mapped again, so a rule cannot feed itself. A `button`
  or key a scene's own code dispatched meets the maps too, but a rule it sets
  off emits what a scene may send and no more: `volumeUp` is refused as the
  scene's.

**`voiceChat`** (`docs/voice-chat.md`) is the one emit that is not the
dispatcher's to carry out: a `button` rule emitting it on a key's `longPress`
makes that key the frame's voice key, and the ESP32 firmware reads the binding
off the map and opens the microphone at the hold, on the button task, before
the dispatcher could (which leaves that key's long press to its `up`:
`event_loop.bound` asks the frame's map). The press is claimed
(`gpio.claimed`), so the rule never fires for it; a
`voiceChat` that does reach a dispatcher (a `button` said over HTTP, a Pi) is
a device command its host logs as unsupported. Only the `eventMap` origin may
emit it, and only the ESP32 host has it. The other keys an ESP32 acts on
itself are the volume keys of a board rendered on the server: a key whose
press or long press the frame's map binds to `volumeUp`, `volumeDown`,
`setVolume` or `toggleMute` changes the board's volume there, logged
`event:mapped` as the dispatcher logs a rule, and is not relayed to the
plane (docs/audio.md "Volume keys on a board rendered on the server").

**Motion** (docs/accelerometer.md) is bound the same way on a frame with an
accelerometer (the reTerminal Sticky, the Waveshare 1.75" AMOLED: the board's
`hardware.imu`, else its preset; the SPA's `utils/accelerometer.ts`
`frameHasAccelerometer`, the iOS app's `Accelerometer.present`). The Android
frame's driver makes the same four events from its app's accelerometer
(docs/accelerometer.md "The Android frame"); its board is no ESP32 preset and
reports no `hardware.imu`, so the settings' motion rules are not offered there
yet. "Button actions" and "Map buttons" both offer a `flick` or a `tilt`
toward one side, a `shake` and the `orientation` it comes to rest in, written
as one rule each:

```json
{"event": "flick", "match": {"direction": "right"}, "emit": "forward", "as": {}}
{"event": "shake", "emit": "sceneSwitcher", "as": {}}
{"event": "orientation", "match": {"position": "faceDown"}, "emit": "turnOff", "as": {}}
```

(`frameEventMap.ts` `bindingRule` / `bindingOfRule`, pinned by
docs/button-map-fixtures.json: a shake has no `match`; a rule matching more,
`x` or `strength`, is the owner's own and kept as it is). No preset binds one:
a motion in the frame's map is taken from every scene, a tilting 2048
included, so "Button actions" says so and points at the scene's own map,
where a rule holds only while that scene shows: a reader turns its pages with
a flick as `forward` and `back` (`sceneMotionBindings`). A motion cannot be a
scene's own key (a `button` rewrite keeps the event's name, and `button` is
not the map's to emit): it is one of the actions above.

`gpio` edges are not touched by a `button` rule (a long press cannot be known
at its `down`); a scene that wants them mapped gets its own `gpio` rules. A
rule firing is logged as `event:mapped` with its `scope` (`frame` or `scene`),
the rule's index, its `as` and, for a replacement, its `emit` — never the
payload. What is not a rule (no `event`; neither an `as` object nor an `emit`)
is skipped. The dispatcher corpus has the cases ("an installed scene's event
map…", "the frame's event map…", "a frame with one scene…").

### `context` in JavaScript

`context.event` is the event's name and `context.payload` its payload. The
contract's `context.keys` says which keys a code node and an app see; both
Monaco editors get their declarations from it, together with a
`FrameOSEventPayloads` interface (`FrameOSEventPayloads["keyDown"]` is
`{ key: string; code: number }`).

### Log lines a control plane follows

`logEvents` are log lines, not scene events. `sceneChanged` — the frame now
shows `sceneId` (the backend's active-scene cache, Home Assistant, the fleet
list). `sceneStateChanged` — the frame's state is worth re-reading.

## Known host differences

The dispatcher is shared, and so is what holds the scenes
(`frameos/single_scene_host.nim`, which a Pi's runner, the ESP32 and the
preview each hold one of: [scene-layouts.md](scene-layouts.md#one-host)), so
these are about what a host *is*, not about what an event means:

| Behaviour | Linux | ESP32 | wasm preview |
|---|---|---|---|
| Display power (`turnOn` / `turnOff` / `toggleScreen`) | the driver acts, then the scene hears it | an RGB LCD switches its backlight and renders nothing while it is dark; e-paper has nothing to switch (it holds its image unpowered); the scene hears it either way | nothing to switch; the scene hears it |
| Device commands | all five | `metrics` has no host; the rest are the firmware's (`fos_events.c`) | none: logged and ignored |
| When a queued event is delivered | the runner thread's message loop | on the task that sent it, before `frameos_nim_send_event` returns; what a render dispatched, right after the render | before `frameos_wasm_event` returns; right after a render |
| An event aimed at a scene that is not the current one (`target`) | delivered if that scene is in memory | dropped: one resident scene | dropped |
| An event before the current scene is built | not a state the runner has: scenes are built when selected | the event builds it (`single_scene_host.send`), so a boot's replayed button press reaches the scene it woke; a scene switch is served without building the scene being left | same as the ESP32 |
| Input devices | pointers and keyboards (evdev: USB, and Bluetooth paired on the frame page through BlueZ), GPIO buttons | GPIO buttons, a touch panel (`fos_touch.c`) and, on an S3 with Bluetooth on, LE keyboards and mice (`fos_bt.c`): `keyDown` / `keyUp` with `linuxCode`, the mouse as pointer 0 with `movementX` / `movementY`, its buttons and `wheel`; US keys, or the frame's `keyboard.json` | the browser's pointer and keyboard |
| The old pointer names (`mouseMove`, `mouseDown`, `mouseUp`) | delivered to a scene that listens for them | delivered to a scene that listens for them (since 2026-10-25: store scenes are immutable, and the Touch test listens for the old names) | delivered |
| `close` on `reload` / `uploadScenes` | not sent | not sent | — |
| A switch to a scene that cannot start | the frame stays on the scene it showed, which is still in memory and hears `open` again; the error is an `event:error` line | the frame is on the new scene, and the render draws the error | as the ESP32 |
| The scene switcher (`sceneSwitcher`) | each tile the scene's last snapshot (`scene_images/`) | names only; selected without a slot (`fos_scenes.c`), the frame kept awake its idle time, never `last_scene` | names only |
| The scene settings (`sceneSettings`) | the scene stays in memory under it | selected without a slot, like the switcher; the scene is let go while it shows, and loads again on the way back (Save's state applied then) | as the ESP32 |

A frame on firmware older than `cloud.since` does not know `scene_event`: the
cloud sends it `cloud.before` where the contract has one (`setSceneState` rides
on `set_current_scene`, Linux only, as before) and refuses the rest.

A fixture runner for the wasm *host* (the bundle under node) is still missing:
the cloud's CI runs the wasm runtime of the pinned release, not of the tree, so
until a job builds the bundle from source such a runner would test last month's
code. The dispatcher the bundle compiles is covered by `test_event_loop.nim`.
