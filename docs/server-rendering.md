# Rendering on the server

An ESP32 frame can hand its scenes to its control plane. The plane runs the
scene in the same wasm runtime the browser preview uses, packs the picture
into the panel's own format and hands it over at every render pull. The frame
keeps Wi-Fi, its schedule, its keys and touch, its panel and its deep sleep,
and stops doing the scene's work: no JavaScript, no image decodes, no TLS
handshakes to the scene's data sources. A battery frame's wake becomes Wi-Fi,
one HTTPS request and the panel refresh.

It also means the scene runs where the plane is, and fetches from there:

- **On a self-hosted backend** a scene reaches what the backend reaches: its
  LAN and a VPN it is on (private ranges, `100.64.0.0/10` included), as a
  backend frame's own runtime could (`docs/lan-access.md`: backend frames
  have no block). What is the backend host's own and never the frame's
  network stays refused: loopback, link-local and the metadata address,
  unless the frame's `network.allowLocalNetworkAccess` is on; set to `false`
  it refuses private ranges too. A virtual frame keeps its opt-in rule (the
  "Local network access" switch in its settings).
- **On FrameOS Cloud** a scene reaches public addresses only: the cloud's
  renderer refuses every private one, whatever the frame's local network
  access says (that switch is about the frame's own network, which the cloud
  is not on).

A request the scene sends without a `User-Agent` goes with
`FrameOS/1 (rendered by its control plane)`, on both planes (Node sends none
of its own, and an API that wants one, GitHub's for one, refused every request
of a frame rendered here while the board itself, `FrameOS-ESP32/1`, was
answered). A scene that names one keeps it.

And the scene is held to bounds where it runs. On a backend
(`backend/app/utils/embedded_render.py`, `backend/tools/embedded_wasm_render.mjs`)
the render process is started with what Node needs and none of the
backend's own environment (no `SECRET_KEY`, no `DATABASE_URL`); one answer
to a scene's request is at most 23 MiB as decoded, counted while it
inflates; and a render with no board to stand in for (a virtual frame, a
preview) still has a ceiling on what its scene may allocate: 256 MiB, or
eight times the canvas where that is more, up to 1 GiB. A board's render
has the board's own ceiling ("Renders run in the frame's memory",
`docs/ai-chat.md`). The files a scene saves sit in the renderer's memory
outside that ceiling, so they have a total of their own (128 MB a render
beside the frame's assets, 64 MB on the cloud, `limitFileStorage` in both
renderers): a write past it fails as on a full disk.

This is the thin-client mode a PSRAM-less board (an ESP32-C3, a classic
ESP32) has always run in, offered as a choice to a board that has its own
runtime (every ESP32-S3).
Neither plane builds firmware for it: the switch is a setting.

What the frame stops doing with its scenes, it stops doing entirely: in
remote mode the firmware runs no scene work (no scene store apply, no
dispatcher). What its keys, its touch glass, its own schedule and its own
HTTP API would have told its scene goes to the plane with the next pull
instead, and the plane's dispatcher runs it (see "Keys, touch and the
schedule").

## The switch

| | Self-hosted backend | FrameOS Cloud |
| --- | --- | --- |
| Where it is kept | `device_config.renderMode` (`"local"` / `"remote"`) | `render_mode` in the frame's settings (`docs/cloud-frames-contract.json`), mirrored on `frames.settings` |
| How the device hears it | `/embedded/settings` → `frame.renderMode` (`fos_settings.c`) | `set_settings {render_mode}` (`fos_cloud.c`), firmware 2026.11.7 on |
| Where the owner sets it | Settings → Power → "Render scenes" (`PowerSettingsFields.tsx`) | the same field |
| What it costs | nothing | one of the plan's cloud-rendered frames, and the refresh floor that comes with them |

The device reports what it runs as `hardware.renderMode` and applies a change
live: the next render pass pulls (or renders) the other way. A board without
a runtime (`localRenderSupported: false`) is remote whatever the setting says.

On the cloud, a frame set to remote counts against `cloud_rendered_frames`
(`frameIsCloudRendered` in `cloud-rendered.ts`; the count's SQL reads the same
setting). Turning it on past the plan's number is refused with
`cloud_rendered_frame_quota_exceeded`; the pictures are paced by the scene,
held to the plan's floor in `X-FrameOS-Next-Render`. A device that is remote by its
own console but not on the plane is refused at the pull
(`not_server_rendered`) and, having a runtime, renders that pass itself.
The same holds for what a device says of its hardware once it is enrolled: a
report of a board without a runtime takes one of the plan's frames only while
there is one, and is not kept otherwise (docs/cloud-frames.md "The plan").

## Nothing to keep on the board

A board rendered on the server runs no scene, so the plane sends it nothing
a scene holds: no scenes (their field values, an app's settings, a photo
album's share link), no scene state, no account API keys. They stay on the
plane, which renders with them.

- **Scenes.** The board holds one empty scene in their place,
  `docs/server-rendered-board-scene.json` (backend
  `SERVER_RENDERED_BOARD_SCENE` in `utils/server_render.py`, cloud
  `serverRenderedBoardScene` in `cloud-rendered.ts`). One and not none: the
  board's scene store always keeps a scene, and a set of one replaces what it
  had, deleting each dropped scene's kept state at once
  (`fos_scene_store_apply_set`, `forget_dropped_scene`); the old scene files
  go at the next boot's sweep. The backend serves it at `/embedded/scenes`
  (a preview too), so the ETag a deploy is acked by is its own. The hub sends
  every `set_scenes` and `scenes_patch` to such a board as a whole
  `set_scenes` of it, under the push's own checksum and scene to show
  (`messageForServerRenderedBoard`), decided as the command goes; the row's
  `scene_hashes` are dropped then, so a board that renders itself again is
  sent its scenes whole, never a patch against the empty one.
- **State and events.** A switch goes without its `state` and a scene event
  without its `payload`: the plane holds them before the queue (backend
  `frames.py`, cloud `holdServerRenderVerb`), and the board, hearing either
  from its plane, only pulls (`dispatch_remote`). A board without the command
  queue (the Pico) is sent `/event/render` and an empty body.
- **API keys.** The backend's `/embedded/settings` carries no service-settings
  group; the cloud's `/service-settings` lists the granted groups with none
  filled in. A group left out is deleted from the board and from its NVS
  cache (`fos_settings.c`), so a board switched over lets go of the keys it
  held. The plane's own render still gets them (`embedded_settings_payload`,
  `server-render.ts` `serviceSettings`).
- **The switch, both ways.** A backend board's next pulls bring the change
  (both ETags move). The cloud's settings route queues the assigned scenes
  again behind the settings push and nudges the key pull
  (`refresh_service_settings`), when the frame was ever assigned scenes:
  what a frame never assigned any holds may be its own, not imported yet.
- **Over USB.** The workspace does not offer to copy scenes onto such a board
  ("Scenes over USB", the firmware update's "Also deploy scenes & settings";
  `frameRendersOnServer` in `utils/renderOnServer.ts`).

What the board keeps is its own: Wi-Fi, its plane's URL and bearer, its admin
login and HTTPS key, its settings and schedule.

## The render pull

```http
GET {plane}/api/frames/{id}/embedded/render?scene=…&width=…&height=…&format=…&rotate=…
Authorization: Bearer …
If-None-Match: "…"
X-FrameOS-Fosb: 2
```

or, when the frame has input for its scene, the same with `POST` and that
input as a JSON body (see "Keys, touch and the schedule").

- **Who**: the backend's frame API key (`server_api_key`), or the cloud
  device's access token (`authenticateFrameDevice`). `{id}` is the backend's
  frame number or the cloud's frame uuid.
- **`scene`**: the scene the device's own runtime is on. Both planes read it
  (see "Which scene" below), but no firmware sends it yet: a frame in remote
  mode runs no scene of its own, so its runtime's scene would be a stale one
  and would undo the plane's switches.
- **`width`, `height`, `format`, `rotate`**: the panel's native size, its
  `fos_pixel_format_t` and the frame's rotation. The cloud draws to them and
  refuses a pull without the first three (`400 invalid_panel`); the backend
  draws to its own copy of the frame and ignores them.
- **`If-None-Match`**: the ETag of the picture the panel shows now, from the
  pull that put it there. Kept in RTC memory, so it survives a deep sleep;
  dropped whenever anything else draws the panel.
- **`X-FrameOS-Fosb: 2`**: the board reads FOSB version 2, the picture
  deflated and as what changed since the picture it shows (see "Only what
  changed"). Sent by a board with PSRAM that can spare the inflater's 48 KiB
  there (never from a C3's internal heap, which its TLS lives on); without
  it the answer is version 1, as before.
- **200**: the FOSB bitmap (`FOSB`, version 1, format, width u16le, height
  u16le, reserved u16, then the packed panel bytes), `ETag: "<first 32 hex of
  sha256(body)>"`, `Cache-Control: no-store`, `X-FrameOS-Scene: <the
  scene drawn, URI-encoded>` (on a 304 too), so the device can name it, and
  `X-FrameOS-Next-Render: <seconds>` when the scene said when it wants its
  next picture (on a 304 too; see "When the next picture is due"), and
  `X-FrameOS-Press: <entries>` where a press on the picture does something
  (on a 304 too; see "The click"), and `X-FrameOS-Tone: <hz:ms,...>` when the
  scene's `frameos.tone()` asked for a sound in this render (on a 304 too,
  once: never with a kept picture served again; the board plays it as the
  answer comes, docs/tones.md). The ETag is the version 1 body's, however
  the picture travels.
- **304**: the picture is the one the panel shows. No body; the device
  leaves the panel alone and logs `render:device skipped unchanged`.
- **Errors**: the backend answers a diagnostic card instead of failing. The
  cloud answers `403 not_server_rendered`, `403
  cloud_rendered_frame_quota_exceeded`, `503 renderer_unavailable` /
  `renderer_busy` (with `Retry-After`) or `502 render_failed {error}`; the
  device keeps the picture it shows and logs `render:error`.

### Only what changed

A 10.3" grey panel's picture is 1.3 MB packed, and a tap changes a key, a
field, a list: at Wi-Fi speeds on an ESP32 the download was most of a tap's
three to five seconds (the E1003, 2026-11-13). A board that says
`X-FrameOS-Fosb: 2` (an ESP32-S3; a C3's pictures are 48 KB and its heap is
its TLS's) gets FOSB version 2:

```
"FOSB" | 2 | format | width u16le | height u16le | flags u16le | sha256 (32) | payload
```

- `flags` bit 1 (`2`): the payload is raw deflate; every version 2 answer
  sets it (the board refuses one that does not). Bit 0 (`1`): the payload is
  a delta, not the picture.
- The sha256 is the packed picture's, all of it: the board checks what its
  panel buffer holds after writing the payload against it.
- The payload, inflated, is the packed picture, or for a delta its changed
  runs, each a u32le offset into the packed picture, a u32le length and that
  many bytes, until the end.

**Which picture a delta is against.** The one the pull's If-None-Match
names, when it is the one this plane served last (the backend keeps it per
frame in Redis, `frame:{id}:delta_base`, eight days; the cloud's is
`frame_server_renders.picture`), of the same panel. Anything else gets the
picture whole. The planes compare the packed pictures in blocks of 64
bytes and send each run of changed blocks whole (`fosb_delta_runs`,
`fosbDeltaRuns`): bounded work on any picture, and the unchanged bytes a
block carries cost little deflated. A delta no smaller than the picture is
sent as the picture. `docs/fosb-fixtures.json` pins the two planes' rule.

**On the board** (`fos_render_pull.c`, host-tested) the payload is inflated
by the ROM's inflater (tinfl: no flash) through a 32 KiB window and written
straight into the panel buffer, a run at a time, which is the picture the
panel shows, so a delta touches only the bytes that changed. Then the hash:
a buffer that was not the base (lent out and drawn over since, or a delta
over no picture at all) does not match, and the board asks for the picture again, whole and without input
(`render:pull` `status: mismatch`); a buffer written into and not checked is
never named in If-None-Match. The checked hash is the display state's, so
the panel's own unchanged-picture check costs nothing more. Each version 2
picture logs one `render:pull` line: delta or whole, the runs, the bytes on
the wire and the pull's milliseconds.

On the E1003 a tap that brought the keyboard up was 46 KB on the wire
instead of 1.3 MB, a key typed 3 KB, a whole picture 80 KB; the pull went
from 3.5–4 s to 0.3–0.6 s.

### The click

A frame clicks the buzzer when a finger lands on something its picture
does something with, the moment it lands: from the touch task, on the other
core, never after the render task hears of the press (it is in a render, a
panel update or a pull for a second or more at a time). It asks the press
map of the picture showing: the runtime's
(`interpreter.pressMap`, the same walk as `pressTakenAt`: a layout first, a
slot answering alone for its part, then the UI's regions that take a press:
a field, an element with a handler for a press, the whole canvas for
a scene that listens for presses itself; not a box that only scrolls, nor the
page of the settings or the scene list, which hear every press only to know
somebody is there: a tap that does nothing makes no sound), turned onto the panel by the
frame's rotation (`interpreter.panelPressMap`). A frame that runs its scene
keeps the one its last render left (`frameos_nim_press_map_takes`, made
after every render on an e-paper board with touch and read with no lock).
Rendered on the server the board has no scene to ask, so the plane sends
its runtime's map with every picture (`frameos_wasm_press_map`):

```http
X-FrameOS-Press: 12,174,1428,1269;!12,90,1860,1269;1635,21,1701,75
```

`x0,y0,x1,y1` in the panel's pixels, `;` between entries, `!` before one
where a press is not taken (a scene inside a layout's hole answers alone for
it). The first entry a press lands in answers; a press in none is not
taken; at most 64 entries, a press past the cut is not clicked at. The board
keeps the map of the picture it shows, and its touch task clicks at the
press and its lift by it (`fos_client_press_taken`, `fos_touch.c` `click`),
as `touch_beep` and e-paper allow. No header: nothing takes a press, or a plane from before it
said: no click. The cloud keeps the map with the picture
(`picture_press_map`, `prerender_press_map`), the backend in the kept
picture's record.

### The panel the scene hears

The plane's canvas is RGBX and its runtime's device `wasm`, which a scene
would read as a colour LCD. `frameos_wasm_set_frame`'s `pixelFormat` makes
the runtime answer for the board's panel instead
(`panel_shape.boardPanelFormat`): `app.frame.color` is false on a black and
white or grey panel (a scene's "auto" draws in high contrast there),
`app.frame.fast` false and `paper` true on anything but an LCD, and the scene switcher and
the scene settings take e-paper's look, as the board's own runtime would:
an ESP32 sets the same value from its own panel at init (`embedded_main.nim`). Its `rotate`
is the board's too: the runtime draws the canvas already turned and keeps
0 itself, but `app.frame.rotate` says the board's rotation
(`app_runtime.boardRotation`), so a layout that puts its chrome beside a
board's keys finds them where the board's own runtime would.
Every phase of a scene reads it, `init()`, an event, a handler and what runs
after an `await` included, never the canvas, which only a render has. The
browser preview running as an ESP32 is told no panel, only the canvas the
board keeps: a 4 or 8 bit one is a grey panel's (`syncBoardPanel` in
`wasm_main.nim`), and a 16 or 32 bit one could be an LCD's or a color
e-paper's, so it answers as the browser does.

### Keys, touch and the schedule

A frame rendered on the server keeps its producers: the button task, the
touch glass, the schedule and its own HTTP API (`/event/<name>`). In remote
mode `fos_events_dispatch` (`fos_events.c`, the one C edge they all go
through) does what it always did with what is the firmware's own (`render`
asks for a pull; `reload`, `restart`, `reboot`, `uploadScenes`; the voice
key, which the button task claims before any dispatcher), and **relays**
everything it would have handed its scene: input (`gpio` edges with
`claimed` and `wake`, `pointerDown` / `pointerMove` / `pointerUp`),
`setCurrentScene` (with or without a `direction`), `setSceneState`, custom
events, `button` said over HTTP, `turnOn` / `turnOff`. Relayed from these
origins only: `driver`, `schedule`, `http:write`, `http:admin`. What came
from the plane itself (`cloud`, a backend command) is the plane's already
and only asks for the pull (it reaches the firmware through
`fos_events_dispatch_from_plane`, which never relays); the console's
`system` stays on the frame (`event:unsupported`). `turnOn`, `turnOff` and
`toggleScreen` are both: the board's backlight is the device's, so it acts
on them, and the scene may listen for them, so they are relayed too.
A **volume key** is the board's too: a key whose press or long press the
frame's map binds to `volumeUp`, `volumeDown`, `setVolume` or `toggleMute`
changes the board's volume on the board, at once and with no network, and
is never relayed (docs/audio.md "Volume keys on a board rendered on the
server").

The relay (`fos_render_relay.c`, pure, host-tested) holds them in order,
each as the dispatcher would have been handed it: origin, name and payload,
the payload's `atMs` on the board's monotonic clock as the button task and
the touch driver stamp it, kept as it goes on the wire. A finger on the
glass keeps its gesture in the touch queue until it lifts, its moves folded
to the newest there, so the plane gets the down, the last move and the up.
At most 32 events and 16 KiB of body; past that the oldest go, logged
`event:dropped`.

The frame sends them **once the input is decided**: no key down, no tap
inside its double-press window (`fos_button_timing.c`, the rule the Pico
sends by), no finger on the glass; a pull due anyway waits for that too (at
most 10 s), so a press never goes in two halves. Then the next pull is a
`POST` (`Content-Type: application/json`) with

```json
{"nowMs": 81234, "events": [
  {"origin": "driver", "name": "gpio", "payload": {"pin": 3, "label": "RIGHT", "level": 0, "action": "down", "atMs": 80410}},
  {"origin": "driver", "name": "gpio", "payload": {"pin": 3, "label": "RIGHT", "level": 1, "action": "up", "atMs": 81020}},
  {"origin": "schedule", "name": "setCurrentScene", "payload": {"sceneId": "news"}}
]}
```

`nowMs` is the board's clock when it sent them; `pointerMove` carries no
`atMs` (the touch driver stamps the down and the up). A schedule entry or
an HTTP event asks for the pull at once; a pull that is due anyway takes
whatever is waiting. A battery frame does not go to sleep while the relay
holds anything (`sleep:held`, reason `input`), within bounds: not on a
critical battery, and three holds in a row at most without a pull the
plane answered; then it sleeps and the input is lost with its RAM. The key that woke it (`wake:
true`) is relayed with the first pull of the wake. The relay is emptied by
a `200` or a `304`, and by a `400` or `413` (a body the plane cannot read
would otherwise be sent for ever); after a network error, a `503` or a
`429` the same events go with the next pull. (A plane that ran them and
whose answer was lost runs them twice; a press is not worth a delivery
protocol.) A pull the cloud refuses (`403`) drops what it carried
(`event:dropped`, reason `refused`); a board that can render then renders
that pass itself, from then on with its own scene hearing its input. Each
pull that carried input logs one `render:relay` line: the count and the
status.

The Pico sends its button edges the older way, `{"nowMs", "edges": [{label,
action, atMs, pin?, wake?}]}` (`embedded_device_input`), and both planes
keep taking it. A body may carry both; `edges` are delivered first.

**On the plane** the input goes into the same render, before it draws:
`frameos_wasm_device_input` (`frameos/relayed_input.nim`) moves every
`atMs` onto the runtime's own clock, as far before its now as it was before
the board's `nowMs`, and sends each event from its origin through the one
dispatcher (`event_loop.nim`), whose origin allow-list, event maps (the
frame's `event_map` and the installed scene's, which both planes hand the
render) and `press` / `doublePress` / `longPress` timing decide what comes of
it, exactly as on the board. Before the scenes load, both planes hand the
runtime what the board's own runtime holds (`frameos_wasm_set_frame`:
`eventMap`, `palette`, `colors`, the panel's `pixelFormat` and `rotate`, and
the backend's `gpioButtons`), so a relayed tap lands where it was on a
rotated frame and the automatic fit aims at the panel's colours. An event whose origin is not one of the four is
not delivered. The scene's log lines about what it heard go to the frame's
log, as for the Pico.

A pull carrying pointer events draws the scene once before it delivers
them, and throws that picture away: a UI's clickable regions and its
handlers are the last render's (`ui/events.nim`), and the plane's process
has drawn nothing yet, so without it a tap lands on nothing
(`frameos_wasm_device_input`; on the bench, 2026-11-12, a tap on the E1003
did nothing). That costs a render more for a pull with a tap, and a scene
whose state moves on with every render moves on twice. A pointer's position
travels as the touch driver sends it, 0..32767 across the picture
(`fos_touch_wire`), never in pixels.

**The plane keeps the scene the render ended on** as its active scene, with
that scene's state: a `setCurrentScene` or a `previous` / `next` from the
event map is a switch on the plane. The scene switcher and the scene
settings (`system/sceneSwitcher`, `system/sceneSettings`) are kept too, so a
tap on a tile in the next pull lands in the switcher it opened; they are
kept only while the frame is awake, as on the board, which never persists
them: when the frame says it is going to sleep, the plane goes back to the
scene they were opened from (`state.from`) before it draws the picture for
the wake. The frame page behind the gear has nothing to show on a plane (its
facts are the device's): with no host behind it the gear is not offered.

The plane's record is also what the workspace shows: the scene showing and
its state come from the plane's store (the backend's `_load_frame_states`
and `/state`, the cloud's `frames.last_state` written at each committed
render), never from what the device reports of its own idle runtime: not its
commands pull, not its render log lines, not the `scene_id` of a picture it
pushes, not its own `/image`. A backend that took those undid every switch
the pull had just drawn (E1003, 2026-11-12). The picture is the plane's too:
the backend keeps what a pull served (the upright scene image, as PNG, after
the answer has gone, one scene at most every 10 s) as the frame's image, and
a picture drawn ahead of a wake is published when a pull takes it.

The board names that scene too: the pull's `X-FrameOS-Scene`
(percent-decoded) is the scene in its `render:*` lines (the start line
names the one drawn last), and the panel's refresh chooser takes it as the
scene shown, so a switch on the plane gets a full refresh, not the partial
one that ghosted when the board compared its idle runtime's scene with
itself. A board rendered on the server does not push its picture back.

A pull with input never takes a picture drawn ahead of a wake.

### Which scene

1. A scene switch the plane sent and the device has not taken yet (a
   `set_current_scene` still pending on the frame's command queue): the
   plane's choice. The device has not heard it.
2. Otherwise the device's `scene`, when it names one of the frame's scenes
   (the firmware does not send it: a frame in remote mode runs no scene of
   its own, and its keys and schedule reach the plane as input instead).
3. Otherwise the plane's own active scene (a built-in scene included, see
   below), then the frame's default scene.

The plane keeps the scene the render ended on as its active scene.

### State and events

The plane is the memory, as for a virtual frame: a scene's state lives on the
plane and is written back after every render (backend: the virtual-frame
state store in Redis; cloud: `frame_server_renders.states`). State that comes
with a scene switch or `setSceneState` goes into that store when it is sent,
before the device hears of it. A `scene_event` waits on the plane and runs in
the scene at the next pull, and the device is sent `render` in its place
(backend `hold_thin_client_event`, cloud `frame_server_renders.pending_events`).

### Errors

A scene that fails still leaves a picture (its error, or a part of it
missing), so the reason goes on the frame's log, as the frame's own runtime
would have put it there: the scene's error lines (an event starting with
`error`, a line with an `error` key, a plain line with the word), 19 at most
for a render, and a `render:error` in front of them when there was no picture
at all. An ordinary pull logs nothing else on a backend. Backend
`render_error_lines` in `utils/embedded_render.py`, for a virtual frame too;
cloud `sceneLogPayloads` in `server-render.ts`, where the frame has
`telemetry:logs`.

A backend's picture drawn before a wake keeps its errors with it, and the
pull that takes it logs them: a line written earlier would say the sleeping
frame was heard from.

### Kept between pulls

A board keeps more than scene state in its memory between renders, and the
plane draws every pull in a new process, so the runtime hands the rest out
after the pull's last render (`frameos_wasm_kept_state`) and takes it back
before the next pull draws or hears anything (`frameos_wasm_set_kept_state`,
once the scene is open and before the drawing that comes ahead of a tap):

- `targets`: what a JSX UI holds (`UiTarget.input`, `ui/events.nim`): the
  field with the focus, its caret and text, the keyboard and its page and
  shift, a list's scroll, an open select, the keys' ring (without it every
  `next` of the board's buttons started over from the top). Not a pointer's passing marks
  (hover, a press, a key's flash), nor a UI the pull did not draw.
- `apps`: each JS app's `frameos.remember` values (`JsAppRuntime.memory`),
  by scene and node, for the apps the pull built. A board keeps them until
  the scene unloads; a scene left and opened again in one pull starts empty,
  as it would there.

`{}` when nothing is kept. The plane keeps it per frame next to the scene
state, opaque (backend: Redis `frame:{id}:kept_state`; cloud:
`frame_server_renders.kept_state`), at most 512 KiB (an ESP32's
`remember` budget for one node), and forgets it when the frame says it is
going to sleep, as the board's RAM would. Module variables are not kept: an
app must not count on them past one render on a board either (the scene
guide's "Where an app keeps its values").
Without the UI part the pull that carried a tap on a key drew the form with
no keyboard, and the tap landed on the form under it: the keyboard opened
and every key closed it (E1003, 2026-11-12).

### Packing

The plane packs the runtime's RGBA into the panel's format exactly as the
backend's thin-client renderer always has (`pack_image_for_panel` in
`backend/app/api/embedded_device.py`; the cloud's port is
`cloud/apps/auth-web/src/lib/panel-pack.ts`): Floyd-Steinberg dithered against
the panel's palette, greys from luma 0.21 / 0.72 / 0.07, Spectra 6's unused
index 4 skipped. A frame whose `dither` setting picks OpenDisplay is
dithered with that instead, the same bytes on both planes
(`docs/dithering.md`). A frame hung at 90 or 270 degrees renders on the swapped
canvas and is turned clockwise by its rotation into the panel's orientation.

Neither plane packs on its event loop: a 13.3" Spectra 6 panel is 0.1 to
0.2 s of dithering, which would stall every other request and every other
frame's pull meanwhile. The backend packs on a worker thread
(`_fosb_off_the_loop`, handed the frame's packing facts, `_PanelFrame`, never
the ORM row). On the cloud the packing runs in the render's own worker
thread, where the pixels are, and only the packed picture comes back, for
the auth-web route and the hub's pre-render alike. The worker
builds its packer from `panel-pack.ts`'s text (`createPanelPacker`, one
self-contained function, which the main thread calls too); if it cannot,
it hands the pixels over and the main thread packs them, logged once as
`server_render.pack_on_main_thread`.

**FrameOS Warm is packed by the runtime.** On a frame whose `colors.dither` is
`warm` the renderer asks the wasm runtime for the panel's own bytes
(`frameos_wasm_pack_panel(rotate)`, then `frameos_wasm_packed`: the packer a
frame runs, over the palette `set_frame` gave it) and wraps them as they are:
the cloud's worker in place of its packer, the backend's harness after the RGBA
on stdout (`packPanel` in the request, `packedBytes` on the state line). It
answers 0 for FrameOS Neutral, a panel without a palette and a runtime from
before the export, and the plane packs as below. A display of inks that takes a
PNG (the USB disk, the virtual frame on a display) gets its ink indices from
the same bytes.

The palette it dithers against is the one the device's own packer would
use (`activePalette(framePalette(stock))` in `embedded_main.nim`):

1. A photo's own dither palette (its colour profile's `palette`,
   `docs/asset-color-profiles.md`), when the scene drew one last in this
   render. The runtime reports it (`frameos_wasm_render_palette`, `[]` when
   none), and it is fitted like the device fits it.
2. Otherwise the frame's `palette` setting (its colour list: the colours
   this panel really shows, measured), fitted onto the stock table
   (`fitPaletteOverride` in `utils/dither.nim`: as many colours as the
   table, or one fewer for Spectra 6, whose hole at index 4 is put back;
   any other length is ignored).
3. Otherwise the panel's stock palette.

Only the palette formats have one (`BWYR`, 7-colour, Spectra 6); the
colours change what each pixel is dithered to, never which index it is
written as. The render itself is told the frame's `palette` and `colors`
the way the device's runtime is, so the automatic fit of drawn images aims
at the same colours.

### A USB disk's picture

A board that is a USB stick for a display (the `USB_DISK` panel,
`docs/usb-disk.md`) asks for a file instead of a bitmap:
`X-FrameOS-Picture: png` and `X-FrameOS-Picture-Max: <bytes>` on its pull.
The plane renders the scene upright at the frame's size (the display turns a
portrait picture itself), packs and dithers nothing, and answers
`image/png`: lossless, compressed harder and then cut to 256 colors only to
fit the board's room, `413 picture_too_large` past that. No FOSB, no version
2 delta, no picture drawn ahead of a wake; the ETag, the 304 and every header
above stay. The plane keeps the PNG as the frame's image, since the board
keeps none (backend `scene_png_for_board` and `_store_served_picture`, cloud
`usb-disk-picture.ts` and the `.frame/image` slot).

## When the next picture is due

A scene decides when it renders next, on the board as on a Pi: its
`refreshInterval` (the scene's setting, a state field with the role
`refreshInterval`, a layout's, a built-in scene's idle time) and, for one
render, `nextSleep` (`logic/nextSleepDuration`), which beats the interval.
A frame has no interval of its own: a scene with no opinion, or a pass the
plane did not answer, waits 300 s (`FOS_PASS_DEFAULT_SECONDS`,
`PK_INTERVAL_DEFAULT_SECONDS`). An `interval` a device still holds from
before (ESP32 NVS, a Pico's stored config, a Pi's frame.json) is ignored, and
`set interval` on either console is taken and dropped, so an older plane's
provisioning still goes through.
On a frame rendered on the server the scene runs on the plane, so the plane
tells the board:

- After every render the plane reads both from the runtime
  (`frameos_wasm_next_sleep`, -1 when the render set none, then
  `frameos_wasm_scene_interval`, 0 when the scene has none) and keeps the
  answer with the picture: `nextSleep` when set, else the interval, else
  nothing.
- Every pull answer for that picture carries it as `X-FrameOS-Next-Render:
  <whole seconds>`: the 200, a 304, a picture reused or kept from before a
  wake (each keeps its own). No header: the scene has no opinion.
- Within reason: never under **10 s** on a backend (a second-by-second clock
  would be a render and a download every second), never under the plan's
  floor for cloud-rendered frames on the cloud
  (`cloudRenderedMinIntervalSeconds`, 300 s), never over **7 days**.
- Never sooner than the board's **panel** can take: a colour e-paper
  panel's full refresh is 15-30 s, so a scene asking for a picture every
  10 s kept a Spectra 6 panel refreshing nonstop (a Pimoroni Inky Frame 7.3"
  Spectra, 2026-11-15). By the panel format the pull names (`format`,
  `fos_pixel_format_t`): **60 s** for Spectra 6 (7) and 7-colour ACeP (6),
  none for the rest. The table is `docs/panel-refresh-floors.json`, mirrored
  by `PANEL_REFRESH_FLOOR_SECONDS` (backend `embedded_device.py`) and
  `panelRefreshFloorSeconds` (cloud `server-render.ts`), each pinned to it by
  a test; both planes apply it to the header alone (`held_to_panel_floor` /
  `heldToPanelFloor`), after their own floor. It holds only the interval a
  scene asks for: a press, a scene switched or a state set by hand still
  pulls at once.
- The board takes it where its own runtime's interval would go
  (`fos_pass_interval_seconds` in `fos_client.c`): its next pass, its deep
  sleep and the `nextRenderAt` it tells the plane, so the picture drawn
  before the wake is drawn for the time the scene asked. A pull with no
  answer (no network, an error) waits 300 s. A Pico thin client does the
  same (`main.c`): it waits, or sleeps on its RTC, for the header's seconds
  (at least 15), keeps the last one through a failed pass, and waits 300 s
  only before any answer said.

## Deep sleep: the picture is drawn before the wake

A deep-sleeping frame says when it will wake (`sleep` with `wakeInSeconds`
and `nextRenderAt`, kept as `next_wake_at` / `next_render_at`). For a frame
rendered on the server, the plane draws its next picture **before** the wake
and keeps it, so the pull at the wake is a download, not a render:

- It starts `lead` seconds before the wake: twice the frame's last render on
  the plane plus 10 s, at least 20 s and at most 90 s.
- The scene's clock is set to the wake's render time (`nextRenderAt`, else
  the wake): the renderers take `nowMs` (the backend harness's request
  `nowMs`, the cloud's `SceneRenderOptions.nowMs`) and shift `Date.now`
  inside the wasm runtime only. A clock face drawn ahead shows the minute
  the frame wakes into.
- It is kept with the scene and the revision it was drawn at. The pull takes
  it when it would draw the same scene, nothing changed since (no state
  written, no event held, no scenes pushed: the revision moved on none), and
  it is within 120 s of the time it was drawn for. Its scene state is
  committed then, not before. Anything else, and the pull renders as it
  always did. A kept picture is used once.
- Its tone is kept with it (a reminder due at the wake, docs/tones.md) and
  sent with it as `X-FrameOS-Tone`.

With the ETag a wake whose picture did not change costs no download and no
refresh at all.

## Battery: what the switch would save

ESP32 metrics carry `renderSceneMs`: how long the last pass took to produce
its picture (the scene on the device, or the pull). The battery popover
(`FrameBatteryPopover.tsx`) models a server-rendered wake as the awake time
less `renderSceneMs` plus 3 s for the pull, puts it through the same cadence
model as the rest of the forecast (`serverRenderForecast` in
`utils/batteryForecast.ts`) and, on a frame that renders itself and
deep-sleeps, says how long the battery would last rendered on the server when
that is at least 10% longer.

## Not yet

- One render keeps one scene's state: if the input switched scenes, the
  scene it left loses what it changed in that same render.
- A tap answers in a pull's time (a second or three on e-paper; on an LCD
  it shows), since the scene runs on the plane: no animation, no
  `hover:` / `active:` light while the finger is down.
- A press sent through the backend's event route to a frame it renders
  (`POST …/event/pointerDown`, a tap in the workspace) is forwarded to the
  board's own HTTP API, not held on the plane like a custom event. The board
  holds a pointer pressed over HTTP until its lift (`fos_client_http_press`,
  ten seconds at most), as it holds a finger on the glass, so the down and
  the up go in one pull; each request is a TLS handshake on the board's own
  HTTPS server, which can take seconds while the render task is busy.
- The ETag is an e-paper fact: an LCD keeps no hash of its panel, so it
  downloads every picture.
- A board that refused once (the cloud's `403`) renders itself for an hour
  before it asks again (`FOS_RENDER_PULL_REFUSED_RETRY_S`), and at once after
  a new `render_mode` push.
- Frame assets. A scene drawn on a plane cannot read the device's assets
  (its SD card, its flash): neither plane hands the render any for a
  hardware frame. A photo album works (its share link is an address the
  plane can fetch). The way there: while a frame renders on the server, its
  plane keeps the frame's assets (the backend's virtual-frame store; on the
  cloud an object store with a size limit, the sweep and account erasure),
  the Assets panel and the asset tools write there, and the render mounts
  them as a virtual frame's are.
