# The scene settings

*Written 2026-10-29. What is left of forms on the frame is in `docs/ui-todo.md`.*

Hold a Home key and the frame shows the settings of the scene showing: its
public fields as a form, to change on the frame itself and save. Swipe down
from the top of a touch screen and it shows the frame's settings (the frame
page, below), whose first row, **Current scene**, is that same form. Cancel,
the same swipe, one up from the bottom or one in from the left (the frame's
`back`) goes back as it was.

| Piece | Where |
|---|---|
| The event that opens it, `sceneSettings` | `docs/events-contract.json` (a `scene-command`), resolved by `frameos/src/frameos/event_loop.nim` |
| The scene, `system/sceneSettings` (the contract's `scenes.settings`) | a system app ([system-apps.md](system-apps.md)): `frameos/src/system/apps/sceneSettings/` (`app.tsx`, the page and its words; `scene.json`; `config.json`), one app for every host, deflated bytecode in an ESP32's image |
| What the page asks of the runtime besides the host's facts (the layouts, a layout's own settings, another scene's picked on the form, the service keys typed on the frame, a scene's live state on a desktop) | `frameos/src/frameos/frame_page.nim`: operations of `frameos.frame` that a system app alone is given (`jsFrame` in `js_runtime/app_runtime.nim`) |
| The fields, the keyboard on the screen, the list that scrolls | the JSX layer's (`docs/jsx-ui.md` "Fields and the keyboard", "Scrolling and clipping") |
| The default bindings | every touch board's swipe down from the top (`{page: "frame"}`: the frame page), a Home key held, the scene list's gear (docs/buttons.md): `TOUCH_EDGE_SWIPES` in `backend/app/utils/button_standard.py`, generated into the firmware's `fos_board_keys_gen.h`, the SPA's `boardKeys.gen.ts` and the Linux devices' `device_event_map_gen.nim` |
| "Button actions" | `frontend/src/utils/frameEventMap.ts` (the actions "Scene settings" and "Frame settings", `{page: "frame"}`); the cloud contract's `event_map` rule allows the emit |

## Opening and closing it

`sceneSettings` is a scene command the dispatcher resolves on every host,
as it resolves `sceneSwitcher`:

- From any scene, it selects `system/sceneSettings` with `state.from`, the
  scene showing, and with what the panel shows of it, read off the scene
  before the switch: `state.fields`, its public fields (name, label, type,
  options, placeholder, secret), and `state.values`, their values now. An
  ESP32 holds one scene: the one under the panel is let go while it shows,
  so the panel carries everything it needs.
- While the panel shows, `sceneSettings` selects `state.from` again, nothing
  saved, or, where it was opened from the scene list with no desktop around it
  (`state.list`), the list (2026.12.8). So the same swipe opens and closes it, and the panel's Cancel
  and a key with the role `back` dispatch it to go back. It never goes back by
  itself.
- The frame's `back` (a swipe in from the left edge on every touch preset,
  docs/events.md) is Cancel too, as a phone's back is: with a field's
  keyboard up it puts the keyboard away first (`ui/events.nim`
  `dismissKeyboard`; a held key's accents, if those are up, before that), and
  the next one closes the panel. `forward` does nothing here.
- `sceneSwitcher` while the panel shows opens the scene list over the same
  scene, nothing saved: the swipe up is the list from anywhere (until 2026.12.8
  it went back to the scene unless asked to `swap`). `sceneSettings` while the
  switcher shows goes back to the scene. `sceneSettings {page: "frame"}` while the switcher shows
  (its gear, docs/scene-switcher.md, and the swipe down) opens the frame page
  over the scene the switcher was opened from instead, with that scene's
  fields for its Current scene row, and Back there is the switcher again. On a desktop, where each opens in a window of its own and stays
  open beside the others ("In a window"), the other one always opens: the
  swipe up over a scene's settings opens the list, the swipe down over the
  list the settings of the scene it was opened from.

Who may say it (`origins`) is the switcher's list: the frame's event map, a
scene, a schedule, the HTTP API with the frame access key or an admin
session, the preview and the runtime. Not a driver (a key is bound through
the event map), and not the cloud, which has no verb for it.

**In a window.** On a frame that runs its scenes side by side (a Pi, an ESP32,
the browser with windows on; `docs/scene-layouts.md` "Windows") the panel is a scene
like the others: a desktop layout gives it a window of its own over the scene it
was opened from, sized there like the desktop's apps rather than the whole panel
(sceneSwitcher's `panelUnit`: the same rule for every built-in scene). There **every
scene's settings are an instance of their own**,
`system/sceneSettings#` and the scene's id (the contract's
`scenes.settingsWindow`; `event_loop.settingsWindows`), so the settings of
several scenes stay open side by side, each with its own `from`, fields and
edits. Save in one sets its scene's fields where that scene runs, in its window
(`setSceneState` aimed at it), and the settings window stays open with the
focus, its Save quiet until the next edit; Cancel goes back to its scene and
closes only it. The code button opens the code editor in a window of its own
and the settings window stays open beside it, as it is when another window is
clicked. The
frame page is one window, the plain `system/sceneSettings`: `sceneSettings
{page: "frame"}` opens it over the scene in front, or over the scene whose
settings are in front, and the gear in a scene's settings brings it forward
instead of turning that window's page. Left for another window, a settings window
stays open there as it was, its page and its edits kept; opened from its scene again, it starts
afresh, and brought forward by its id it is as it was left. Everywhere else (a
frame without a desktop, an editor's preview) the settings are the one scene
they always were. The scene switcher stays one window. In the Windows 98 sample a
scene's settings open from the gear button at the left of its window's title bar
(a window behind comes forward first; open already, they come forward), and the
frame's from Start's Control Panel and the tray; in macOS from the gear at the
right of the title bar and the menu bar's Settings, the frame's from System
Settings in the Dock and the status icons; in BeOS from the gear box on the
window's tab, the frame's from Preferences and the Deskbar's tray; in Classic Mac
from the gear box on the title bar and File's Get Info, the frame's from About
This Frame, the clock and the Frame icon; in NeXTSTEP from the gear on the title
bar and Info's Inspector, the frame's from Info Panel and the Dock's clock; in
OS/2 Warp from the gear on the title bar and the window's system menu, the
frame's from System Setup (an icon, the LaunchPad, the Desktop menu) and the
WarpCenter's clock; in Omarchy from the window's name in the bar and the menu, the
frame's from Setup in the menu, the bar's signal and battery and Super+Ctrl+W; in
Commander from F4, the frame's from F1 and the clock.

## The frame page

The frame's own settings, **Frame settings**: what a swipe down from the top and
the scene list's gear open. On a scene's form opened straight over its scene (a
Home key held, docs/buttons.md; a desktop window's own settings) a gear left of
Save opens them, where Cancel becomes Back and Back is that form with its edits
kept: on a board with keys alone it is the way there. **No other page has the
gear**: not the frame's list, its sections or its Service keys, nor the scene's
form that the list's Current scene row opens, where Back is the list. (Until
2026.12.5 it was on all of them, lit on the frame's pages, where it went to the
scene's form: one row of the list it stood over.) On a rectangular panel the gear and
the code button beside it (docs/code-editor.md) are wider than they are tall,
for a thumb.
The code button is on the scene's page, where it opens the scene's code, and
on the frame page's Layout, where it opens the layout's shown there; the rest of
the frame page and its Service keys are the frame's and have none. The swipe that
opened the panel closes it from any page. `sceneSettings {page: "frame"}` (a
swipe down from the top in every touch preset, the tray of the Windows 98
layout) opens straight on the frame page, and there Back from its list goes to
the scene, or to the scene list where it was opened from that. `{page: "layout"}`
(a tap on the title or the time of the Table of Contents layout) opens it straight on
its Layout page, and there Back and Save go to where it was opened from, not to
the page's list. Without it the panel opens on the scene's form, off Wi-Fi or on a
scene without fields too, and on the frame page only when no scene is showing
(an ESP32 with nothing installed opens it from its status screen, which has a
Settings button, as a Pi's has beside one for the scene list).

**Current scene.** The list's first row, under its buttons and over Wi-Fi, is the scene the
page was opened over, by name: it opens that scene's form, where Back goes to
the list again (and from the list to the scene), however the panel was opened. So a swipe down reaches the
scene's settings in one tap and the frame's sections from the same list. On a
desktop (`builtInScenesStay`) the scene's settings are a window of their own:
the row asks for `sceneSettings {page: "scene"}`, which the dispatcher answers
over the frame page with that scene's window (`settingsWindows`), the page left
open in its own. There is no row over no scene (an ESP32's home) or a built-in
one. Until 2026-11-30 the swipe down opened the scene's form, and the frame
page was behind its gear.

**A list of sections.** The frame page is a list, as a phone's settings are:
the buttons that act on the frame, then the Current scene row and a row for each section the host has,
its name, how it stands now (cut short where it does not fit) and a chevron.
A row opens its section's page under the section's name; Back, a key with the
role `back` and the frame's `back` (once any keyboard is away) go one step:
from a section to the list, from the list to the scene's form. Leaving a
section lets go of what was edited there and not saved, and a section opens at
its top with nothing typed. Save is in the header only on a page with
something to change (the sections with fields, the scene's form, the
service keys), and a section stays up after its Save, so a join, a scan or a new
scale shows where it was asked for; Layout alone, done with once saved, goes back
to the list. It was one page holding everything until
2026-11-29, which had grown longer than a small panel can show. Safe mode
(`docs/scene-layouts.md` "Safe mode") opens straight on Layout, as a layout is
what it is for. The host hears `open` when the frame page comes up and `close`
when it goes, whichever section shows: a section changes nothing for it.

The page is built in the scene (`frameos/src/system/apps/sceneSettings/app.tsx`)
from facts the host hands over, so every host shows the same words. Three
hooks (`frameos/src/frameos/frame_settings_hooks.nim`), set by the host's
runtime; a JS app the owner lets have them reads and uses the same three
(`frameos.frame`, `docs/terminal.md`):

| Hook | What |
|---|---|
| `frameSettingsRead` | on every render: nil when the host offers no page (a plane's render of a board) or the frame's control plane turned it off (below); else `wifi` (`state`: connected, connecting, notFound, auth, hotspot, unset, off; `ssid`, `hotspot`, `asked` and `switching` ("The setup hotspot", below), `rssi`, `ip`, `networks` in range, `scanning`, `password`: one is saved; absent: no Wi-Fi to set here), `rotate`, `renderScale`, `managedBy`, `version`, `actions` (what the page may offer besides Render again and Reboot: `restart` on a Pi, with `hotspotOn` or `hotspotOff`; `linkCloud` and `adopt`, below), `cloudLink` (`code`, `uri`) and `adopt` (`address`, `seconds`) while a link is under way, `note` (what the last Save could not do), `clickSounds` (`silent`, `normal`: only on a frame that makes sounds), `volume` (0 to 100) and `muted` (only on a frame that is heard: an ESP32 with a buzzer or a codec's speaker, a Pi with a sound output; docs/audio.md) with `soundOutputs` (each `id`, `kind`, `name`, `present`, and `media` / `feedback` where that kind of sound goes now), and on a Pi `soundMedia` and `soundFeedback` (the output ids chosen, "" automatic), `soundSources` (the mixer's sources, as `app.frame.sound.sources`: a Pi, and an ESP32 that plays or records), `soundInputs` (each `id`, `kind`, `name`, `present`, and `record` / `voice` where that use hears now) with `microphoneOff` and `inputGain` (-12 to 24 dB), and on a Pi `soundRecord` (the input id chosen, "" automatic; `soundVoice` likewise on a host with a voice chat and more than one input: an ESP32 has one), only where there is an input or one was chosen, `awakeAfterInputSeconds` (0 to 3600: only on a frame that deep-sleeps), `sleepMark` (only on one of those whose panel draws the moon), `brightness` (5 to 100: only where the glass can dim), `frontlight` and `frontlightWarmth` (0 to 100: only on a frontlit e-paper), and on an ESP32 `clock` and `updateState` (0 idle, 1 checking, 2 current, 3 available, 4 failed, 5 installing; `fos_ota_check_t`) with `updateVersion`, and on an S3 and a Linux frame with BlueZ `bluetooth` (`on`, `ready`, `pairing`, `devices`: each bond's `address`, `name`, `keyboard`, `mouse`, `connected`; while pairing `found`: each new device heard, `address`, `name`, `keyboard`, `mouse`, `connecting`; absent: no Bluetooth in the image, or on a Pi no BlueZ, no adapter or no evdev driver); `localApi` (`url`, `access`, and while they are asked for `key` and `link`: absent on an ESP32); `about`, what the frame is (below, "About") |
| `frameSettingsApply` | Save: what changed, `wifiSsid` with `wifiPassword`, `rotate`, `renderScale`, `clickSounds`, `muted`, `soundMedia`, `soundFeedback`, `microphoneOff`, `inputGain`, `soundRecord`, `soundVoice`, `awakeAfterInputSeconds`, `sleepMark`, `clock`, `bluetooth`; and with no Save, `brightness`, `frontlight`, `frontlightWarmth` or `volume` as its bar moves (`live: true` while a finger drags it: set, not kept; the volume sounds one note at its level when the finger lifts); and with no Save, a source's `sourceLevel` (`{source, volume, muted, live}`, its bar and Mute) and `stopSource` (a source's key, its Stop) |
| `frameSettingsAction` | `open` and `close` as the page comes and goes, `scan`, `checkUpdate`, `installUpdate`, `linkCloud`, `adopt`, `cancelLink`, `btPair` / `btStop` (a minute of pairing), `btConnect <address>` (pair with one found), `btForget <address>`, `showAccessKey` / `hideAccessKey` / `newAccessKey`, `hotspotOn` / `hotspotOff` |

The page is for somebody at the frame. A key or a tap that came in over the
frame's HTTP API with the frame access key (origin `http:write`,
`docs/events.md` "Origins") is not that: for the run of a scene on such an
event the dispatcher holds the three hooks nil (`withholdFramePage`), which
every reader already takes for "no page here", with the code host and the
store's actions (docs/code-editor.md, docs/scene-store.md), and the scene
settings take no input from it. Input a scene made up (origin `scene`: a
`uiAction`, a pointer, a key) is treated the same: any scene may open the page,
none presses anything on it. The key printed on a frame's QR code picks scenes; it does not
restart, update or re-join the frame through the screen.

| Host | Where | Wi-Fi | Rotation and scale | Restart |
|---|---|---|---|---|
| ESP32 | `main/fos_frame_settings.c`, through `embedded_runtime.nim` | the station's (`fos_wifi.c`); 64 names by name, case ignored | NVS; the scale live, a rotation restarts | is a reboot: the page shows Reboot alone |
| Linux | `frameos/frame_settings_linux.nim`, installed by `frameos.nim` | the portal's code (NetworkManager or wpa_supplicant), on a thread of its own; a frame on its hotspot lets it go for the join and raises it again on a failure | `persistFrameApiUpdate`, then a reload or a restart, as a cloud push | Restart FrameOS |

What the list holds, top to bottom:

- **A card**, only when there is something to say: what the last Save could
  not do (the host's `note`) and a restart on its way after a new rotation.
  Every section has the same lines at its top.
- **The buttons**, above the rows (which can run longer than the panel):
  **Render again**, **Restart FrameOS** (where the host lists it) and
  **Reboot**. Restart, Reboot, and on their sections Install update, Update
  scenes, Turn on setup hotspot and Unlink ask for a second tap ("Tap again", red); anything else in
  between asks again. Render, Restart and Reboot send the contract's device
  commands from the origin `panel` (`docs/events-contract.json`), so every
  host runs the restart and reboot it runs for a schedule. An Android frame
  has **App settings** in Reboot's place, which opens its app's own
  (`docs/android-frame.md` "The panel's own settings"): an app cannot reboot
  its device.
- **The rows**, each only where the host hands over what its section holds
  (`frameList` in the scene; `test_scene_settings.nim` "the_frame_page_lists_its_sections"):

| Row | What it says | Its page |
|---|---|---|
| Wi-Fi | how the frame is doing on it: connected to what, can't find it, wrong password?, connecting, the setup hotspot | a card (Wi-Fi, signal, address), **Turn on setup hotspot** / **Turn off setup hotspot** (a Pi: "The setup hotspot"), **Wi-Fi network** and **Password** |
| Bluetooth | Off, On, or how many keyboards and mice are connected (an ESP32 S3 with Bluetooth; a Linux frame with BlueZ, an adapter and the evdev driver) | **Bluetooth keyboards and mice**, and while it is on the **Bluetooth** card (below) |
| Display | the rotation (or Auto-rotate) and the scale | the bars **Brightness**, **Light** and **Light color**, then **Scale**, **Rotation**, **Auto-rotate**, **Waveform** |
| Layout | the layout the frame shows its scenes in (a frame with layouts on it) | the **Layout** select, and under it the fields of the layout picked (`docs/scene-layouts.md` "On the frame") |
| Sounds | the volume (or Muted), Silent or Normal, Recording or Microphone off | the bar **Volume**, **Mute**, **Playing now** (each source with its bar, Mute and Stop: docs/audio.md "The mixer"), **Tap and click sounds**, and on a Pi **Media plays on** and **Signals sound on**, then **Microphone** (on while it works), **Microphone gain** and **Records with** |
| Power | the battery, else how long a tap keeps it awake | the battery, **Stay awake after a press or tap** |
| Date and time | the clock (an ESP32) | **Date and time** |
| Updates | a release waiting, scene updates, else up to date | Version, Update, Scenes; **Check for updates** / **Install update**, **Update scenes** |
| Managed by | the plane that manages it, or Nobody where one can be linked | the same, and **Link to cloud** / **Link to backend** ("Connecting the frame"), or **Unlink** ("Unlinking") |
| Service keys | | the keys typed on the frame (below, "Service keys"), where the host keeps them |
| Local API | the frame's address and port (a Pi, an Android frame) | **Address**, **Access key**, **Show access key** / **Hide access key**, **New access key** (below, "Local API") |
| About | the version | the version and what the frame is (below, "About") |

What the sections hold:

- **Wi-Fi network**: a select box of the networks in range, the saved one first
  when it is not among them, and "Other network…" for a hidden one (an input
  to type its name), with a refresh button on its line that scans again; a
  scan runs when the frame page opens off Wi-Fi (an ESP32) or on a scan older
  than 30 s (Linux).
- **Password**: the saved one never shown; what is typed shows with the eye
  on its line (any secret field has it), and hides again with a second tap or
  when the section is opened again. On an ESP32 an empty one keeps the saved
  password for the same network and means an open network for another; a
  Linux runtime holds no password (NetworkManager or the supplicant does), so
  there an empty one is an open network.
- **Rotation**, with a line under it: a new rotation restarts the frame, and
  on an LCD any rotation but 0° adds a
  noticeable delay to every frame of an animated scene. A turned panel cannot
  be drawn on directly, so each frame is copied to its place (30 ms at
  480x480 on an ESP32, `packImageRgb565`); on e-paper the frame is packed
  anyway.
- **Scale**: Automatic (with what that is on this panel), then every step of
  `RENDER_SCALE_STEPS`, 0.25x to 3x, on any panel, as the control plane
  offers them. Below 1 everything is drawn smaller. The scale is the frame's: a
  scene with its own (`settings.renderScale`, a `renderScale` field) keeps
  it. The settings panel and the scene switcher follow it too (below).
- **Volume**, **Mute**, **Media plays on**, **Signals sound on**: the
  frame's one volume and mute, which every sound obeys, and where each kind
  of sound goes (docs/audio.md). The two selects are Automatic (saying the
  output that plays now) and each output the frame lists, one not there now
  "(not connected)". A change is kept and said in a `sound:volume` or
  `sound:route` line, which a backend adopts; a cloud frame's next state
  carries it.
- **Tap and click sounds**: Silent or Normal (`ClickSounds` in the scene, a
  list so another mode is one entry and its name on the host), only on a frame
  whose host hands `clickSounds` over: an ESP32 with a buzzer, a codec's
  speaker or a status LED that follows the notes (`fos_buzzer_sounds`). Silent
  mutes a press's feedback (the touch and key clicks, a double press, a
  held key, a refused press, the loading chirp: one gate, `clicks_heard` in
  `fos_buzzer.c`); the voice chat's cues and the restart notice stay. Live,
  no restart; NVS `click_sounds`, default normal; the console's `set
  click_sounds silent|normal`. A plane's `touch_beep` (e-paper touch clicks)
  still works as it did, under it.
- **Brightness** (a glass whose level the host can set: the ESP32's
  displays `fos_display_brightness` drives, the round AMOLED's register and a
  backlight's PWM, which `fos_client_brightness_now` says by being set; a Pi's
  backlight with levels under `/sys/class/backlight`, never a GPIO one with
  `max_brightness` 1, as the HyperPixels have): a bar to drag and a step down
  and up beside it, which the keys reach, 5 to 100 % (never dark: the idle
  dim's `dim_brightness` is where 0 lives). No Save: each level goes to the
  host as the finger moves, `live` while it is down (on the glass at once,
  not written), kept when it lifts and at each step. An ESP32 keeps it as the
  `brightness` setting (NVS, `set brightness`), a Pi in `state/brightness`,
  put back at its start (the kernel forgets it). While the page is up the
  idle dim never shows: touching it is input.
- **Light** and **Light color** (a frontlit e-paper: the XTEINK X4 Pro's
  cool and warm LED strings, `fos_frontlight.c`): two more bars like
  Brightness's (`Bars` and `setBar` in the scene), on the glass as the finger
  moves, with no Save: Light from off to 100 %, Light color from cool to 100 %
  warm. A step is 10 %, and 5 % from 10 % down, where the eye tells
  levels apart best. The bars stand first on the page, above what waits for
  Save (until 2026.12.6 both were choices that showed nothing until Save, and
  nothing said so). Neutral, 50 %, is both
  strings at the level; toward an end the other string dims to off. The
  frame's own, like Tap and click sounds, and no plane adopts it: NVS
  `frontlight` (default 0, off) and `fl_warmth` (default 50), the console's
  `set frontlight` and `set frontlight_warmth`. Two keys of the frame turn it
  off and on again at the level it had (`fl_last`; docs/buttons.md "The
  light"). Dark while the screen is
  turned off and in deep sleep.
- **Stay awake after a press or tap** (an ESP32 that deep-sleeps: `deep_sleep`
  or `deep_sleep_on_battery`): how long a press or a tap keeps it up before it
  sleeps again, the web app's Power choices (Sleep as soon as it can, 1, 5, 10,
  30 minutes; `AwakeAfterInput` in the scene) and the frame's own value when
  it is none of them. Live, no restart; NVS `awake_input`, default 300 s; the
  console's `set awake_input <seconds>`.
- **Sleep mark** (the same frames, where the panel is an e-paper with a
  partial waveform: the only ones that draw it): the small moon over the
  picture while the frame sleeps, on or off. Live, from the next sleep; NVS
  `sleep_mark`, on by default; the console's `set sleep_mark 0`.
- **Date and time** (an ESP32): the frame's clock in its own time zone, as
  YYYY-MM-DD HH:MM. Saved to the system clock and the board's battery clock
  where it has one. A frame that reaches the internet goes back to network time
  at its next sync, which the page says. One field and no `strftime`, which
  alone brings 12 KB of libc into the image.
- **Bluetooth keyboards and mice** (an ESP32 S3, `main/fos_bt.c`), the
  Bluetooth section's: a switch that takes effect on Save, no restart (`fos_bt_set_enabled`: the stack is
  started, or stopped and its heap given back; when memory is too short to
  start it now, the note says it starts at the next restart). While it is on, a
  **Bluetooth** card lists every bonded device by the name it serves (GAP
  Device Name, kept in NVS beside the bond; a bond without one by its
  address), what it is, connected or not, each with **Forget** (a second
  tap: the bond, the name and the link go). Under them **Pair a keyboard or
  mouse** opens a minute in which the frame lists the new HID devices it
  hears advertising (by the name in their advertisement or scan response,
  else their address), each with its own **Pair**: nothing new connects by
  itself, a picked one is connected and paired ("Just Works") at its next
  advertisement, and the minute starts again from the pick. **Stop** closes
  it early. Bonded devices come back by themselves, as before. The
  page is drawn again when a device comes or goes and when the minute ends
  (`fos_bt_set_change_hook`). No plane is told: the console's `bt` is the
  same list.
  On a Linux frame (`frameos/bluetooth_linux.nim`, `bluetooth/fos_bluez.c`)
  the same section and the same words run on BlueZ over the system bus
  (sd-bus, loaded when first asked for: a frame without systemd or BlueZ
  shows no section), offered where the evdev driver runs, since it is what
  reads the keyboards and mice once the kernel makes them input devices (an
  e-paper Pi's image loads none). The switch is the adapter's `Powered`, kept
  in `state/bluetooth` and set again at every start because BlueZ powers an
  adapter on when it starts (a frame whose owner never set it keeps what its
  system does); a radio rfkill blocks is unblocked where the runtime is root.
  **Pair** is BlueZ's discovery of both radios (a keyboard from before
  Bluetooth LE answers an inquiry), and the list is the human interface
  devices heard, in the order first heard so a button stays under the
  finger. A picked one is paired with no agent ("Just Works", as BlueZ pairs
  for a NoInputNoOutput host: a keyboard that asks for a typed PIN does not
  pair), trusted so BlueZ lets it back in when it reconnects by itself, and
  connected; a failure is the page's note. **Forget** is `RemoveDevice`, the
  bond and the link. A paired phone or speaker is not listed. The worker
  reads BlueZ once a second while the page shows or a pairing runs, and not
  at all otherwise.
- **Update** (an ESP32 whose flash has a slot for one): the page asks whether a
  release exists when it opens on Wi-Fi, at most hourly, and on **Check for
  updates** (`fos_ota_check_start`: the same manifest and signature checks as
  an install, nothing downloaded). **Install update** asks for a second tap and
  takes the same path as the plane's own update (`fos_ota_request`). Who is
  asked is who holds the frame: its backend, its cloud, and on a frame no
  plane holds the cloud it would link to (FrameOS Cloud unless it was told of
  another), as nobody, at the public manifest
  (`GET /api/frames/firmware/manifest`; `fos_ota.c` `release_source`). Such a
  frame asks only from this page and the console's `ota`, never by a timer:
  nothing is installed on it that nobody at the frame asked for. On Updates,
  with the version.
- **Scenes** and **Update scenes** (a frame with a control plane, on Updates): how many
  store scenes on the frame have a newer version, and a button that updates
  every one the frame may take in one push. Both are the scene store's
  (`docs/scene-store.md` "What has updates"): the page reads the store host's
  facts (`sceneStoreRead`, its `updates` and `busy`) and asks it for
  `updateAll` (`sceneStoreAction`), so no host has a hook of its own for it,
  and the words stay on the page. It asks for a second tap, as Install update
  does. One only the owner may take is counted and left to the owner. A
  frame with no plane, or whose plane does not list updates, shows neither.

Save is lit only while there is something to save, on any page, and goes
quiet once it is pressed: that is how the page says it took it. On a section
of the frame page it hands the host what was edited there, and the host
applies what differs from what it has; the section stays up, and a join, a
drop or a scan result draws
it again (the ESP32 while `fos_scenes_settings_shown`, a Linux frame between
`open` and `close`). A rotation restarts the frame on an ESP32 (and the
runtime on a Pi): after that Save the card at the top of Display and of the
list says "Restarting to turn the screen" (`restarting` in its state), and the ESP32 waits for that redraw to
finish before it restarts, up to 30 s, so the frame never goes blank without a
word (it looked like a crash on a reTerminal Sticky, 2026-11-22). A new scale is
drawn at once, this page included (the ESP32 hands it to the runtime every
pass; a Linux frame sets it in the live config instead of reloading, which
would rebuild every scene, this page among them).

**At the frame's scale.** The settings panel and the scene switcher are laid
out at the frame's render scale as a scene is (sceneSwitcher's `uiScale` /
`uiRoom`), sized for a panel of 480 px and less (`panelUnit`: the panel's
shorter edge up to 480, a desktop window's 400): at 1.5 everything is half
as large again with less room, and the pointer is divided back. A bigger
panel shows more of them at the same size; the scale makes them larger, and
the automatic one picks it from the panel (2 on the reTerminal E1003's
1872x1404, docs/jsx-ui.md "Scale"), as it does for every scene. They stop at
0.75 and at a layout of 160 px (3x on a 480 px panel; 320 px until 2026-12-22,
when 2x and up drew as 1.5x on a reTerminal Sticky), so the page that sets the
scale can always set it back: where few letters fit across, its margins give
way, a label is cut short and a row says its name alone (`L.tight`), and the
scene list has no search. That is why the frame page's Scale offers every step
whatever the panel (until 2026-11-28 it offered only those leaving a 320 px
layout: 1.25x at most under 480 px), and names the automatic one for the
panel.

**Turned off by the control plane.** The frame's `frame_settings_on_screen`
(frame.json `frameSettingsOnScreen`, on unless the owner turns it off in the
frame's settings, on both planes) decides whether the gear shows. Off, the panel
is the scene's form alone; the scene's settings themselves go with the swipe's
event map rule ("Button actions"). So that a frame whose Wi-Fi broke while it
was off can still be fixed at the frame, the device has the last word:

- a Pi: a file named `frameos-settings-unlock` on the boot partition (`/boot` or
  `/boot/firmware`), while it is there (`frame_settings_lock.nim`);
- an ESP32: `set settings_unlock 1` on the USB console, until `set
  settings_unlock 0`.

### The setup hotspot

A Pi's Wi-Fi section turns its setup hotspot (`portal.nim`) on and off.
**Turn on setup hotspot** asks twice, as the frame leaves its Wi-Fi network
for it: the hotspot's own screen comes up with its name, its password and the
two QR codes, and "Set up Wi-Fi here" there leads back to this page. It goes
when a join works, when its time is up (`network.wifiHotspotTimeoutSeconds`)
or with **Turn off setup hotspot**, and the frame is then back on the network
it had. A hotspot that ran out of time leaves this page up when it shows.

**Joining a network while it is on.** The radio is the hotspot then, so Save
lets it go, waits until the network picked is heard (five scans at most: a
network the radio has not seen yet fails at once), joins it, and raises the
hotspot again when that fails, without leaving the page. What the page shows
through all of it is the network picked: the host says it as `asked`, from
Save until the frame is on it, or until the page is opened again. `ssid` is
never the hotspot's own name (it was, and the field went back to it at every
Save, which looked as if the choice was lost). After a failure the card says
"Could not join", and a password typed alone is for the network picked.

`hotspotOn` and `hotspotOff` are the page's alone: `frameos.frame('action',
...)` refuses them in any other app, as it does `unlink`. A Pi has them and an
ESP32 does not: its hotspot takes the panel and parks every scene, this page
included, until a network answers, and a board with a touch screen never
raises one ("A boot that does not wait for the network", below).

### About

The About section says what the frame is, for somebody at the frame who
wants to know (or is asked) what it runs on; its row on the list says the
version. It is read, never set. The
host hands the facts over as `about` in `frameSettingsRead`, numbers as they
are: bytes as bytes, `[total, free]` for what fills, seconds for the uptime.
The page has every word and every unit (`AboutRows`, `addAbout` and
`addBytes` in the scene, in 1024s: "5.2 MB free of 8 MB"), so a fact means the
same on every host, and a fact the host leaves out is a row the page leaves
out.

| Fact | Row | ESP32 (`put_about`, `fos_frame_settings.c`) | Linux (`about_linux.nim`) |
|---|---|---|---|
| `chip`, `soc`, `cores`, `mhz` | Chip | the target (`fos_board_target`: "ESP32-S3"), its cores and clock (`fos_cpu_mhz`) | uname's machine (aarch64 is "ARM 64-bit", armv7l "ARMv7 32-bit", armv6l "ARMv6 32-bit") after a Pi's SoC (the device tree's `brcm,bcm…`), the cores, cpufreq's clock |
| `board` | Board | the hardware preset (`hardware_preset`), absent on a board nobody provisioned | the device tree's model ("Raspberry Pi 4 Model B Rev 1.4") |
| `system` | System | | /etc/os-release's PRETTY_NAME |
| `display` | Display | the panel (`panel`) | none: the page takes the frame's `device`; either way with the panel's size from the frame's config |
| `psram` | PSRAM | the PSRAM heap, `[total, free]` | |
| `memory` | Memory | internal RAM, `[total, free]` | MemTotal and MemAvailable |
| `flash` | Flash | the chip's flash | |
| `storage` | Storage | `/state` (SPIFFS), `[total, free]` | the filesystem the frame runs from |
| `card` | SD card | the card's size, while one is mounted (not its free space: a FAT card can take seconds to count it) | |
| `uptime` | Uptime | since boot | /proc/uptime |
| `mac` | MAC address | the station's | the Wi-Fi device's, else wlan0, eth0, end0 |
| `hostname` | Host name | the DHCP host name, when one is set | /etc/hostname (`systemHostname`) |
| `frameId` | Frame ID | the backend's id for it, as text | |
| `server` | Server | the backend's URL, or the cloud's while the cloud manages it | the backend's address, or the cloud provider's while the cloud manages it |
| `build` | Build | the first 8 hex digits of the ELF's SHA-256 (as `usb_api status` has it whole) | |

The browser preview says `chip: "wasm"` ("WebAssembly") alone. The version is
the card's first row (and Updates' too). Each value sits beside its name where the two fit, and
under it where they do not (`flex-wrap`), wrapped rather than cut: on the
2.01" watch (240x296) and inside a round panel's circle every word stays on
the glass (`test_scene_settings.nim` "the_about_card"). A JS app with `frame` reads
the same facts (`frameos.frame("read")`, `docs/terminal.md`).

### Connecting the frame

A frame that no control plane holds (no cloud link of any kind, no backend
with its key, no claim token queued) and that has a panel to show a code on
says **Managed by: Nobody** on the list, and that section's page offers **Link
to cloud** and **Link to backend**, under a line that says what they are for. The host decides what is offered (`actions`:
`linkCloud`, `adopt`); the words are the page's. Either button then shows the
same page:

- the plane's name, its **code** (large, in the panel's accent where it shows
  colors: sky on an LCD, red on a color e-paper), where it is entered, a line
  that says what to do, and **Cancel**;
- a **QR code** of what the person has to share, black on white as a camera
  reads it best, beside the words, and left out (the words say "open …"
  instead of "scan …") where the panel leaves no room for one that scans
  (under 96 px);
- while the cloud has not answered yet, or has and the frame is enrolling,
  "Waiting for cloud.frameos.net…" (the server it asked) and Cancel;
- for the cloud, the server under its name and a **Cloud address** field
  under the page, saved with **Save**: where Link to cloud goes from then on
  (an ESP32's `cloud_url`, a Pi's link state `provider_url`; typed without a
  scheme it is `https://`, empty is FrameOS Cloud's own, plain `http://` only
  to a local host). A link under way or stopped starts over against it; a
  link made is never moved;
- a cloud link that stopped stays up saying why, with **Try again** and
  Cancel: no FrameOS Cloud answered at that address (`reach`, with the HTTP
  status or "no answer"), the address is refused (`address`), the cloud
  would not take the code (`refused`), nobody entered it in time (`lapsed`),
  or the approved frame could not enroll (`enroll`). A Pi notes `reach` on a
  link it keeps retrying (a provider away, Wi-Fi not up yet) as well.

The host hands the page one fact for it, `link`: `{to: "cloud" | "backend",
code, where, qr}`, and for the cloud `server` and, once stopped, `failed`
(the word above) and `detail`. Starting either ends the other; **Cancel**
(`cancelLink`) ends either, never a link made and never a local network
access code, and so does **Back**, which goes back to Managed by.

**A code lives only while its page is up, and never long.** Leaving the
frame page any way (Back, the scene's settings, another scene, a window beside
it: the host's `close`) ends a code still waiting to be entered, and a cloud
link that stopped; a cloud link already approved and enrolling finishes. A
backend's code is good for 300 s and five tries (`fos_lan_access.h`,
`local_access.nim`). It is no part of the local network code's wrong-code
budget: `POST /api/adopt` takes no login, so anybody on the network could
spend that for days. A cloud
link shows codes for 15 minutes from the press at most (`PANEL_LINK_SECONDS`
on a Pi, whose device flow starts a new code when one lapses; one window
held to it on an ESP32), then stops as `lapsed`. Nothing of a page's link
outlives the process: an ESP32 keeps it in RAM, and a Pi drops a link the page
asked for when it starts (`dropPanelLinkAtStart`), so a crash or a reboot
never shows a code again with nobody at the frame. (The setup portal's link,
which has no page, keeps its marker and its start budget.)

- **The cloud** (`linkCloud`; not offered to a Pi whose frame.json names a
  backend, which the cloud refuses to enroll): the device flow of
  `docs/cloud-frames.md` "B. Link code on the device", run off the render
  task (a Pi queues `state/cloud_link_code_pending.json` for the hub thread,
  `device_flow.nim`; an ESP32's cloud task, `fos_cloud.c`, which a frame that
  was never on the cloud starts at its first Link to cloud). `where` is the
  page the code is typed in without its scheme, `qr` is
  `verification_uri_complete`, the same page with the code in it
  (`/device?user_code=…`, which the cloud's device page fills in). The phone
  apps take the code too, or that link pasted (`docs/mobile-apps.md` "Add
  frame"). Approved,
  the frame enrolls with the flow's token and is cloud-managed, with what a
  claim-token frame is granted: the account's service keys, its logs and
  metrics (`/api/device/start` adds them to a `frame:managed` link), and it keeps
  the local network access its scenes had (`docs/lan-access.md`). A Pi also
  draws its code and a QR over any other scene, as it did before.
- **A backend** (`adopt`): six digits, the local network access ceremony with
  the scope `adopt` (`local_access.nim`, `fos_lan_access.c`: five tries, five
  minutes). `where` is the address to type
  (`ip:8787` on a Pi, the IP alone on an ESP32's port 80) and `qr` is that
  address and the code, `192.168.1.20:8787 123456`: the frame does not know
  its backend's address, so its QR code cannot open it; a phone shows the
  text, and pasted into the **Adopt frame** form's address (the web's or the
  phone apps') it fills the address, the port and the code (`adoptPaste`,
  `adoptFrame.ts`). In the
  form the code stands in for the admin login: the backend reads
  `GET /api/adopt` on the frame (8787, then 80) and sends the code to
  `POST /api/adopt`:
  - a Pi answers with its admin login (minting one, `admin` and a random
    password saved to frame.json, when it has none), and the backend goes on
    as an adoption by password does: reads `GET /api/frames/1`, imports the
    scenes, writes the service keys they use through `POST /api/settings`
    and its address and key back (`adopt_standalone_frame`,
    `backend/app/api/frame_sync.py`);
  - an ESP32 is sent `{code, backend, apiKey, frameId, sendLogs}` for a row
    the backend made from what `GET /api/adopt` said (platform, panel,
    preset, size), writes them to NVS and restarts, and from then on is a
    backend frame like a USB-provisioned one (`sendLogs` is that
    provisioning's `server_send_logs`, which no settings pull carries). It
    keeps its board settings and its scenes: the backend reads them over the
    board's HTTP API with the key it was just given
    (`GET /api/frames/<id>/scenes`, then each scene) as soon as it answers
    again, into the row and the deploy baseline
    (`backend/app/utils/embedded_scene_import.py`). Until they are read the
    row says so (`embedded.sceneImport`) and the board is sent no scenes: its
    scene pull answers 503 and the board keeps what it holds, and its next
    check-in reads them.

  Either way the scenes come with the service keys they use: the frame is
  granted the groups its store scenes declare (`service_setting_groups`), as
  installing them from the store grants them, and a scene of the owner's own
  gets what it declares without a grant. A key the frame held of its own
  stays where this backend has none to send: an ESP32's are the keys typed
  on its frame page (the rest are a plane's, pulled every boot), and a Pi's
  frame.json keeps a group this backend never shipped, through the admin
  route and an SSH deploy alike. Keys typed on the frame page stay on either
  and win over the backend's (below, "Service keys").

  `GET /api/adopt` says nothing but `{"adopting": false}` while no code shows;
  `POST /api/adopt` answers the ceremony's tokens (`code_required` 400,
  `invalid_code` / `too_many_attempts` 403, `code_expired` 410, `rate_limited`
  429) and `managed` 409 on a cloud-managed frame, the token alone on an
  ESP32 (the backend has the words). FrameOS Cloud adopts nothing: the
  cloud's half is the link code.

**Both codes are presence codes.** Whoever enters the cloud's code first
links the frame to their account, and whoever sends the backend's adopts it,
so reading either off the panel is the proof of being at the frame, as with
the local network access code (`docs/lan-access.md`). The page is the only
place either is drawn (a Pi's runner draws the cloud's over other scenes, and
neither runner nor firmware draws the adoption code as an overlay), and while
one is under way **no picture is kept**: a Pi does not store the render
(`setLastImage`; `GET /image` and the scene snapshots keep the one from
before), an ESP32 keeps its preview snapshot empty (`store_snapshot` in
`fos_client.c`, `fos_frame_settings_code_pending`). An app reading the facts
through `frameos.frame('read')` gets them without `link`, and no app starts
or ends a link or says where the cloud's goes: `frameos.frame('action', ...)`
refuses it `linkCloud`, `adopt` and `cancelLink`, as it does `unlink`, and its
`'apply'` reaches the host without `cloudUrl` (a server of an app's choosing
would approve its own code). A frame with no
panel (a Pi whose device is only a picture) is offered neither: its picture is
all it shows, and that is exactly what is not kept.

### Unlinking

A frame a plane holds (the card's **Managed by** names it) has **Unlink**
on Managed by where the link buttons were (the host's action `unlink`). It asks first, on a
page of its own: "Unlink from FrameOS Cloud?" (or the backend), what the frame
keeps (its scenes, its Wi-Fi) and what stops (scenes, settings and commands
from it), with **Unlink** and **Cancel**; and **Unlink** asks again ("Tap
again") before it acts. Back and Cancel go back to Managed by.

- **The cloud:** the plane hears it first where it can be reached (`POST
  /api/backends/unlink` with the frame's own token: its frame there says
  revoked, as when the owner revokes it), and the frame forgets the link
  whatever it answers: a Pi resets its link state as the admin page's
  Disconnect does (on the page's worker thread), an ESP32's cloud task demotes
  it (`fos_cloud_unlink`, `cloud_demote`, the provider's service keys with it).
- **A backend:** a Pi clears `serverHost` through the same update a Save that
  clears the server makes, which sends the backend `server:detached`
  (`backendChangeNotice`), and restarts; an ESP32 clears its backend URL, key
  and frame id and the service keys the backend sent, and restarts. The
  backend's row stays until its owner removes it there.

The frame is then a frame no plane holds, and the page offers **Link to cloud**
and **Link to backend** again. An app's `frameos.frame('action', 'unlink')` is
refused: no scene takes a frame out of its owner's hands.

### Local API

How to call the frame from the owner's own network ([local-api.md](local-api.md)):
its address and port, and its HTTP access key, **Hidden** until **Show access
key**, then with the control page's link as a QR code. The host shows it for
five minutes, or until **Hide access key**, another section or the page's end.
It is treated as the presence codes above: no picture is kept while it shows,
an app's `frameos.frame('read')` gets no `localApi`, and a frame with no panel
is not offered it. **New access key** asks twice: the old one stops working at
once. Under a self-hosted backend it is not offered, since the backend holds
the key and deploys it. An ESP32 has no such key and no such row.

### Service keys

**Service keys**, a row on the frame page's list, opens a page of its own (Back
goes to the list, Save keeps what was edited and goes back there): the frame's
service keys, the API keys and addresses the apps read with
`frameos.getSetting` or a field's `settingsKey`. It has one field for every key
of the services FrameOS knows (`docs/services.json`, written into the scene by
`generate_services.py`), one for each key of another service the frame holds,
and at the end **Another service** and **Its key**, a name (`todoist.token`,
docs/service-keys.md) and its value. A name that cannot be one is said on the
page, and nothing is saved.

- **Typed here, a key is the frame's own.** It stays on the frame, never told
  to a plane (as the Wi-Fi network), and through pushes, deploys, reboots, an
  unlink and an adoption: a Pi keeps it in `state/service_keys.json` (0600;
  no deploy writes under `state/`), an ESP32 in NVS (`svc_typed`, in the
  namespace `factory-reset` erases). At most 4 KB.
- **It wins over the plane's, field by field.** An app's `getSetting` answers
  the key typed here, else what the plane sent (`frame_service_keys.nim`
  `withServiceKeys`, read by `jsGetSetting`, the one reader of service keys on
  a frame). A frame no plane holds has only these. An address typed here
  (Home Assistant's, Immich's `url`) takes its group whole: a plane's token
  never goes to an address typed at the frame, so its token is typed here
  too. A token typed here for the plane's address goes there.
- **What the page shows.** A field holds what was typed here, a secret behind
  the eye of a password field. What a plane sent is said in the empty field:
  an address as it is, a secret only as "Saved (type to change)", never its
  value; "Not set" for neither. An emptied field removes its key, and the
  plane's is used again.
- Typed keys are read off the host when an app first asks for one, on the
  render thread (`serviceKeysLoad` / `serviceKeysSave`, set by
  `frame_settings_linux.nim` and `embedded_runtime.nim`; an ESP32's NVS is
  `fos_service_keys_load` / `_save` in `fos_frame_settings.c`). The browser
  (the playground, a scene preview) holds them in the runtime's memory
  (`holdServiceKeys`), gone with a reload or a Restart, and draws
  the scenes again on a save. A host that sets
  neither (a plane's render of a board) offers no page.
  They are not among the three hooks, so `frameos.frame` (the Terminal,
  docs/terminal.md) neither reads nor types them. Save logs
  `settings:frame:keys` with the fields' names, never a value.

### What a control plane learns

- **Service keys typed here: nothing** (above, "Service keys").
- **Wi-Fi: nothing.** A network set here is the device's alone, as the
  console's and the setup portal's are. Neither plane is told the network's
  name and no password leaves the frame. A backend learns the address alone,
  from an ESP32's commands pull (`ip`), so it can follow a frame that joined
  another network without a reboot: `frame_host` moves under the bootup's rule
  (the claim must be the address the request came from, a hostname stays;
  `backend/app/utils/embedded_report.py`).
- **Rotation and scale: the plane adopts them**, so the next deploy keeps what
  the person at the frame chose:
  - The cloud's settings mirror follows `hardware.rotate` and
    `hardware.renderScale` in every hello and `state`, unless a `set_settings`
    is still on its way (`settingsWithReported` in `frames.ts`, the hub's
    `followReportedSettings`). An ESP32 sends a `state` after a scale change
    (`fos_cloud_request_state`); a Pi's hub client sends one when its config's
    rotation or scale moved.
  - A backend takes them from the frame's log line `{"event":
    "settings:frame", "origin": "panel", "rotate": 90, "renderScale": 1.5}`
    onto the row and the deploy baseline, so the drawer offers nothing to
    deploy for them (`backend/app/utils/frame_settings_adopt.py`).
- **Tap and click sounds: the plane adopts them** like the rotation: the
  `settings:frame` line carries `"clickSounds": "silent"` when it changed,
  and an ESP32 sends a `state` with `hardware.clickSounds` (and
  `hardware.sounds`, whether the board makes any sound at all) for the cloud's
  mirror. The planes set it the other way as `clickSounds` (a backend's
  settings pull) and `click_sounds` (the cloud's `set_settings`), `silent` or
  `normal`; a name the firmware does not know is normal.
- **Stay awake after a press or tap: the plane adopts it** the same way: the
  `settings:frame` line carries `"awakeAfterInputSeconds": 60`, and the
  hardware report `hardware.awakeAfterInputSeconds`. A backend keeps it in the
  row's `device_config` (`awakeAfterInputSeconds`, which its settings pull
  sends back), the cloud as `awake_after_input_seconds`; 300 is the default
  neither writes.
- **Sleep mark: the plane adopts it** the same way: `"sleepMark": false` on
  the `settings:frame` line and `hardware.sleepMark`; a backend's
  `device_config.sleepMark`, the cloud's `sleep_mark`, on the default neither
  writes.
- **Brightness: the plane adopts it** on an ESP32 the same way: the
  `settings:frame` line carries `"brightness": 40` when it was kept, and the
  hardware report `hardware.brightness`. A backend keeps it in the row's
  `device_config` (`brightness`), the cloud as `brightness`; 100 is the
  default neither writes. A Pi's stays on the Pi: no plane sets a Pi's
  backlight.
- **Flashing an ESP32 again** erases its network, and the browser flasher sends
  the plane's stored one (the backend's Network settings).

**Flash** on the ESP32-S3: the PR that made the page says what it cost. The
host writes its facts as text, not with cJSON, and the page's words live once,
in the scene: keep it that lean.

### A boot that does not wait for the network

A frame with a touch screen is set up on that screen: it never waits for its
network before it shows a scene, and never puts up a setup hotspot in its
place. The page above is where it joins.

- **ESP32** (`fos_wake_wifi_plan` in `main/fos_wake.c`, host-tested in
  `test_fos_wake.c`; `main.c` and `fos_client.c` carry it out): a board whose
  touch panel answered at boot (the SenseCAP Indicator, the Sunton, the round
  AMOLED, the reTerminal Sticky and E1003) starts its scenes at once and joins
  the stored network behind them. The scene renders again when the join
  lands, but only if it drew before it: a join that beats the first render
  costs e-paper no second refresh. Its first render does not wait for a cloud
  session's queued commands either (up to 20 s): what they bring renders
  after. A sleeping e-paper board's timer wake, which nobody tapped, waits for
  the join before its one render, at most 45 s after boot, and a touch, a key
  or a console event ends that wait (the log's `wifi:wait` says how it ended:
  `joined`, `input`, `timeout`). A join that does not come opens no hotspot:
  the board draws without it and sleeps again, where it used to stay up with
  its hotspot until the network came back. With no network saved and no scene
  to show, the first picture is this page, not a status screen that says to
  swipe for it.
- **Linux** (`frameos/boot_network.nim`, `test_boot_network.nim`): a
  HyperPixel's scene starts at once. The network check (`networkCheck`), the
  supplicant's join and the boot hotspot's decision run on a thread of their
  own (`startNetworkCheckBehind` in `portal.nim`), the scene renders again when
  the check answers, and while this page is offered a failed check raises no
  boot hotspot (`wifiHotspot: bootOnly`). With the page turned off, the hotspot
  is still the way to set the network at the frame, and comes up behind the
  scene. On every Linux frame the hotspot is for one that is on **no**
  network: where the check fails and the frame has an address on a network it
  joined (`keepsNetworkWithoutInternet`, by Wi-Fi or cable), it stays there
  and says "no internet", at boot and after the hotspot's own setup form.
  With "Wait for network before rendering" off, the check runs for the boot
  hotspot alone and asks for no internet at all: an address on a network
  answers it (`NetworkCheck.localOnly`).

**What still waits:** every frame without a touch screen (e-paper, an HDMI
screen, which may have no input at all, an ESP32 with no touch panel: the 45 s
join and the hotspot when it fails); an ESP32 asked to update at boot (console
`ota`, the backend's action), which joins first and then runs the updater; the
timer wake above; and a HyperPixel whose frame says `networkCheckOnTouch`
("Wait on the touch screen too" in a backend's Network settings), which waits
for the check and raises its boot hotspot like any other frame. An ESP32 has
no network check setting: `networkCheck*` are a Linux frame's.

## Saving

**Save** is `setCurrentScene {sceneId: from, state: values}`, from the
origin `scene`; in a scene's own settings window on a desktop it is
`setSceneState {state: values}` aimed at that scene instead, and the window
stays (above). Every host already applies a switch's `state` to the scene's
public fields (`interpreter.nim` `applyPublicStateFromPayload`): the Linux
runner to the scene it kept in memory, the ESP32 and the preview once the
scene is loaded again, before its `open`. A field that persists (`persist:
"disk"`) saves itself as it does for any change; the others last as long as
the scene does.

Every public field is sent, changed or not: on an ESP32 the scene comes back
from its defaults and what it persisted, so a value set from the outside
before the panel opened (a schedule's `setSceneState`, the cloud's) would
otherwise be lost. A value goes back as the scene's state holds it: a
number for `integer` and `float` (a text that is no number is not sent, and
the scene keeps what it had), a boolean for `boolean`, the text for the
rest (a `json` field's text the scene parses).

Another scene picked at the top of the form ("Another scene", below) is
where Save goes: `setCurrentScene {sceneId: <that scene>, state: values}`,
the frame switching to it, with the fields edited there alone. The rest is
what the scene starts with anyway, and a value it holds as it runs (a Pi
keeps its scenes in memory) is newer than the one the form read off what it
saved. Nothing edited, Save is that switch alone.

## The form

Drawn by the app's JSX in the system runtime, like the switcher: a header
with Cancel, the scene's name (the host's scene list,
`sceneSwitcherListing`) and Save; under it the fields in a list that scrolls
(`overflow-y-auto`), one row each:

| Field type | Row |
|---|---|
| any with `options` (select) | a select box (`docs/jsx-ui.md`): its list opens over the panel and scrolls |
| `boolean` | a switch beside the label; a tap anywhere on the row flips it |
| `text`, `json` | a `<textarea>` |
| `integer`, `float` | an `<input type="number">`: the keyboard opens on its number pad |
| `secret: true` | an `<input type="password">`, an eye on its line showing what is typed (`HShow`) |
| `string`, `color` (its hex), `date`, `font`, `path`, any other | an `<input>` |
| `node`, `scene`, `image` | left out: what they hold is not text |

A tap on a field brings up the keyboard on the screen under the form,
which scrolls to keep the field in sight (`docs/jsx-ui.md`). A fast panel
gets a dark form that shows presses; e-paper black on white, no press shown
(a key is a refresh there) and a scroll shown when the finger lifts.

A scene with no field to show says so: "This scene has no settings."

**Another scene.** Over the fields, where the frame has more than one scene
(`app.frame.scenes`), a select box says which scene the form is of: the
frame's scenes in its order, the one it was opened over held. Picking another
puts that scene's fields in place of these, with what it would start with:
its fields' defaults and what it saved over them, asked of the runtime as the
Layout section asks for a layout the frame does not wear
(`frameos.frame('layout', id)`, `frame_page.nim`, `types.layoutToWear`; an
ESP32 reads the scene off its slot beside the one it holds, `sceneLoader`).
What was edited of the last one's is let go, and the scene it was opened over
gets its own back as they were left, edits and all. The header names the
scene picked, its code button opens that one's code, and Save is lit, as it
goes there ("Saving", above); Cancel goes back to the scene it was opened
over. Not on a desktop, where a scene's settings are a window of their own
and the windows are how another scene comes forward. Each option is a node of
the form's: with 256 scenes the form holds 77 KB more in the system runtime
on a 64-bit host (`what_the_pages_hold` in `test_scene_settings.nim`), given
back when it goes. Until 2026-12-19 the form was of the scene it was opened
over alone, and the way to another was the scene list.

**A round panel** (`frameos/panel_shape.nim` `panelIsRound`: the HyperPixel
2.1" Round, Waveshare's round HDMI LCDs, the ESP32-S3-Touch-AMOLED-1.75) keeps the form inside
its circle, `RoundInset` (12 px) in from the rim, as the switcher does: the
scene's name in the top arc, Cancel and Save centred under it (the gear
between them on a form that has one), and the list as wide as the circle is where the list
ends (as far below the centre as it starts above it). With the keyboard up
it sits on the circle's lower half (`docs/jsx-ui.md`), the name makes way
for the buttons, and the list ends above the keys. `test_scene_settings.nim` checks
every hit region and every pixel drawn, the keyboard down and up. The frame
page there is laid out the same way: "Frame settings" (or the section's name)
in the top arc, Back under it and Save beside it on a section with something
to change, its rows in the list as wide as the circle (which ends above the
keyboard while it is up): a round touch board joins Wi-Fi on it like any other
touch board. Either list's scroll bar is an arc along the rim
(docs/jsx-ui.md "Scrolling and clipping").

## The scene

Built into the runtime, not installed, exactly as the switcher: in no scene
list, never pushed, never persisted (no `scene.json` on Linux, no
`last_scene` or `pending_scene` on an ESP32, `fos_scenes.c`
`is_built_in_scene`), its state in memory only. Closed, it lets its form's
input state go (`forgetUiTarget`): opened again, no field has the keyboard
and the list is at its top. `isBuiltInScene` names both built-in scenes for
every host; `single_scene_host.nim` picks the export by id, and the Linux
runner registers it with the system scenes (`system/scenes.nim`).

## Flash

What it costs on the ESP32-S3 image is in the PR that added it, measured
against the forms layer it stands on.
