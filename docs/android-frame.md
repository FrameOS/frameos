# The Android frame

An Android device (`android-frame/`) as a FrameOS **frame**, not a client: the
runtime draws on it the way it draws on a Pi or an ESP32, and the app is its
panel and its glass. There is no WebView, no HTTP in the frame path, and no
port of the engine.

```
FrameOS runtime (native bionic binary, built with the NDK, inside the APK)
  └─ drivers/androidFrame      (frameos/src/drivers/androidFrame, compiled in)
        ├─ reportPanelCanvas(RGB565, rotates) → the runtime keeps one 565
        │                                       canvas and hands it the scene
        ├─ render(image)             → copies it into a slot of the app's
        │                              ashmem region (the fd comes over a socket)
        └─ input thread              → dials the app's abstract socket and
                                       sends DriverInputEvents to the host
                                              ↓
android-frame/ (the app)
        ├─ owns the region, maps it, paints the newest slot (3 slots, never
        │  overwrite one that is drawn or waiting)
        ├─ touches → "d/m/u id x y" lines on the socket, one per finger
        ├─ is the HOME screen: starts on boot, Home never leaves it
        └─ on a physical turn saves `rotate` through the runtime's frame API
```

## The transport

The picture lives in an **ashmem region the app owns**, mapped by both
processes: the app allocates and maps it, the runtime maps the same pages as
its frame buffer. Nothing about a frame touches the flash.

```
u32 'ARMF', width, height, stride, slotSeq, frames, rotate,
    panelWidth << 16 | panelHeight
then two RGB565 slots of width * height * 2 bytes
```

`slotSeq` is `seq << 1 | slot`, published after the pixels and the geometry are
in memory (a release store), so a reader that sees the new word reads a whole
picture. A runtime that takes the region over *continues* the count from the
word the previous one left (`seq = slotSeq >> 1` then `+ 1`): resetting it to 0
reads as a new frame naming slot 0 before anything was drawn, and a host that
was watching draws the stale picture there — the torn stripes seen after a
watchdog restart. `width`/`height` are the scene as the runtime drew it (the
panel's dims, swapped at 90/270), `rotate` is the turn the app applies while
drawing,
and the panel word is fixed (`1280 << 16 | 800` for the DPF103). The region is
sized once, from the physical display (`getRealMetrics`, folded or not), before
the first layout: a rotation swaps width and height, so a slot still fits and
the size never has to change (a mapping that shrinks under a reader is a
`SIGBUS`).

**Both sockets are the app's and its runtime's alone.** An abstract name has no
permissions: whoever binds it first has it, and before Android 9 (SELinux keeps
apps apart from there on) any app on the device may connect. So each end asks
the kernel whose process the other is (`SO_PEERCRED`: `MainActivity.Door`,
the driver's `connectInput`) and lets go of one that is not the same user. A
new socket between the two does the same.

**The fd travels, not a path.** A process Android spawns inherits no fd but
0/1/2 — `java.lang.Process` closes the rest — so the app hands the region over
on an abstract socket of its own (`@frameos-shm`): the driver connects, writes
`F\n`, and reads back the size as text with the fd attached in `SCM_RIGHTS`
(`android-frame/jni/frameosshm.c` is the one native piece; the driver's
`requestShm` is the other side). The name belongs to one screen at a time, so
both sockets (`MainActivity.Door`, the touch one too), the region and the
runtime go with the activity that made them: Android destroys and makes it
again when the app is closed and opened, and when the font size, the language
or dark mode changes. Until 2026.12.5 the region's socket stayed open with the
screen that was gone and gave the next runtime its region, which was a black
screen until Android ended the app. Reopening `/proc/<pid>/fd/<n>` is not an
option: on this kernel it opens a fresh, empty ashmem region (`mmap` fails with
`EINVAL`).

Java cannot map the region itself: an ashmem `MemoryFile` reports a file size
of 0 on Android 10 and later, so `FileChannel.map` refuses it — and copying the
region per frame was 11 MB at 72 fps, 64% of a core. `jni/frameosshm.c` maps it
once into a direct `ByteBuffer` (read-only: the runtime writes, the app only
looks) and the loop reads the picture in place. The app draws the first picture
it finds there instead of waiting for a publish after the first read: the
runtime can render before the app's read thread is up (the Moto, 57 ms against
~150), and adopting that picture as "seen" left the panel black until the
scene's next frame — an hour for a clock.

`$FRAMEOS_ANDROID_DIR/frame.bin` remains as the fallback for a runtime started
with no app, or an app that could not make a region: same layout, one
memory-mapped file the driver creates (`0666`), never resized downward. A
headless run on the emulator works that way.

The app owns the touch socket — an **abstract** one (`@frameos-input`), so there
is no file and no SELinux file label the runtime would have to be allowed to
connect to (a `shell_data_file` socket is refused to an Android app:
`avc: denied … tclass=sock_file`). The driver dials it and reconnects when the
app restarts; input is `d id x y` / `m id x y` / `u id x y` / `c` in panel
pixels — one line a finger, `id` the app's own pointer id (a line with no id is
an app from before multitouch, finger 0), `c` letting every finger go — turned
into `dikPointerDown` / `dikPointerAbs` / `dikPointerUp` / `dikPointerCancel`
with the wire scale of `docs/events-contract.json`, and `g x y z` in
thousandths of g for the accelerometer (the section below). The driver writes
one line back, `s`: show the app's settings ("The panel's own settings").

**The frame's sound** shares the socket (docs/audio.md "The Android frame";
`drivers/androidFrame/sound_link.nim`, `Sound.java`). From the app:

| line | what it says |
| --- | --- |
| `o <rate> <name>` | it plays, mixing at `<rate>`, to the route named `<name>`; again when the route moves |
| `r <json>` | how each sound goes: `{rate, waiting, players: [{id, state, time, duration, error, note, meta}]}` |
| `h <id> <frames>` | then `<frames>` x 4 bytes, stereo s16 little-endian: what was heard of a sound, for its bars |
| `v <volume> <muted>` | Android's media volume (0 to 100) and mute (0, 1), at the start and when it settled after a change |
| `v - <muted>` | muted before the frame told it a volume (a muted stream reads 0 on newer Android): the mute alone, the frame keeps its volume |
| `v fixed` | this device's volume is fixed: the app applies the frame's in its mix |

From the runtime, beside `s`:

| line | what it says |
| --- | --- |
| `P <json>` | what plays now, each player's id, key, `src` (a URL, the pinned address with `host`, or a file's path), start, loop, paused, analyse, gain, preamp, bands, left, right |
| `V <volume> <muted>` | the frame's volume, when the runtime moved it |

The driver's input thread reads the socket with a `poll` of 50 ms while
something plays (250 ms while nothing does, 1 s with no app), so the plays
reach the app between touches; every write to the socket, the app's and the
runtime's, is one whole line under one lock on its side.

## The driver

`frameos/src/drivers/androidFrame/androidFrame.nim`, registered as the
`androidFrame` driver in `backend/app/drivers/drivers.py` and mapped from the
device name `android.frame` in `backend/app/drivers/devices.py`. It is a
driver module like any other (the codegen writes `frameos_driver_*` exports), so
it builds as a shared library with
`frameos/tools/build_driver_libraries.py` and as part of a runtime built for
this device.

- **No evdev**: the app is the input device, and there is no `/dev/input` to
  read. That is why `drivers_for_frame("android.frame")` returns the driver
  alone.
- **Rotation is the panel's**: the driver reports `rotates = true` (from
  `render`, where the host polls it — a `threadvar` written at init is not what
  the render thread reads), so `drivers.render` hands it the scene as drawn and
  the runtime keeps one RGB565 canvas across rotations. The app draws the
  picture turned by the header's `rotate`; the driver only publishes it. A
  touch is scaled from the app's window to `frame.json`'s width/height — the
  canvas the runtime normalises the wire position across, and whose rotation
  `panelToScenePoint` then undoes. Sending the window's own pixels was wrong
  as soon as the canvas was smaller than the panel: everything past the
  canvas' width clamped to one edge, so half the screen "did not react".
- **No framebuffer, no `/dev`**: nothing here opens a device node.

## The app

`android-frame/` — one Activity, no libraries, built with the SDK tools
(`android-frame/build.sh`; no Gradle, no signing key in the repository). Two
JNI libraries: `libframeosshm.so` (the region's fd and its mapping) and
`libframeossound.so` (the runtime's mixer core, `fos_mix.c`, for the frame's
sound: docs/audio.md "The Android frame").

- the newest frame is copied into a free bitmap and painted by a plain `View`
  (not a `SurfaceView`: its layer is not caught by `screencap` and it sits
  behind an opaque window on the emulator tested);
- a frame leaves the queue only once it reached the screen;
- `HOME` + `LAUNCHER`, `singleTask`, `configChanges` for every configuration
  that must not recreate the activity; installed as an ordinary app, two Back
  presses in a row leave it and stop the runtime, while as the home screen
  Back only hides the panel;
- immersive flags include the `LAYOUT_*` ones so the picture's area never
  shrinks while a system bar shows.

### Reporting a scene

A tile of the app's scene list held down opens **Report** (`ReportPage.java`),
as the line at the end of the list says: a reason to tap, sent to the store's `POST /api/store/device/scenes/{id}/report` with no
account and nothing typed. The reasons are the store's
(`deviceReportReasons` in auth-web's `scene-reports.ts`): change both. The
report is in `/admin/reports` like any other, "(from a frame)". The settings
end with links to the privacy policy and the terms. Google Play asks for all
three.

### Swipes

An Android frame is a touch screen with no keys, so it runs the HyperPixels'
event map until it is given one (`device_event_map.nim`, the SPA's
`deviceEventMap`): up from the bottom is the list of scenes, down from the top
the frame's page (with App settings), in from a side the scene's own back and
forward. In the immersive mode the app runs in, Android shows its bars for a
moment at a swipe from an edge and hands the app the touch all the same.

### A fixed panel, the turn in the picture

The activity is locked to landscape (`screenOrientation="landscape"`), so the
window is always the panel (1280×800) and never resizes. On a tablet made to
lie on its side that is the display's natural orientation; on a phone, whose
natural one is upright, Android turns the display a quarter for it, and that
turn (`displayTurn`) is taken off the sensor's angle and out of the
accelerometer's axes. The device's physical angle comes from an
`OrientationEventListener` (the accelerometer; it works while the activity is
locked), snapped to 0/90/180/270 and debounced by 200 ms. The listener counts
the device's turn counter-clockwise while frame.json's `rotate` and
`Canvas.rotate` count clockwise, so the snapped angle is inverted
(`(360 - angle) % 360`) before it is saved. A turn saves
`rotate` through the runtime's own frame API (`POST /api/frames/<id>`,
`{"rotate": 90}`) with the reused admin session: the runtime writes
`frame.json` atomically and reloads itself. The app never writes that file —
the runtime's writer is the only one, which also keeps the two from racing.

The runtime then renders the scene at the turned size (`800×1280` at 90/270)
into its kept RGB565 canvas; the driver copies it and the app turns it when it
draws (`canvas.rotate`), which the GPU does for free. The picture exactly fills
the panel after the turn — no scaling, no letterbox — and the display's own
rotation animation never runs. A reload costs ~15 ms on the DPF103 (a heavy
scene can take a few hundred ms to rebuild); the old picture is shown until the
new one arrives.

Touch is even simpler: the window is the panel, so `MotionEvent.getX/Y` is
already a panel pixel. The app sends it as is, and the runtime's
`pointerToScenePoint` turns it into the scene's pixel with the same `rotate`
(`180` included). No inverse transform in the app or the driver.

### Scale

Android knows how dense the glass is and how large its owner wants things on it
(Display size in its settings), so the runtime's automatic render scale
(docs/jsx-ui.md "Scale") is Android's, to a whole number: the app starts the
runtime with `FRAMEOS_DISPLAY_SCALE`, the display's density over 160 dpi, and
starts it again when that changes. A 2560x1600 tablet at 320 dpi is 2, the
DPF103 (1280x800, 160 dpi) 1. A layout keeps 480 px of the shorter edge, so a
phone at 2.6 is 2. The frame's own Scale setting wins, as everywhere. A control
plane is not told: its select says "Automatic (Android's display size)".

### The accelerometer

The app is also the frame's accelerometer (docs/accelerometer.md): a
`SensorEventListener` on `TYPE_ACCELEROMETER` (the raw reading, not the
system's filtered gravity, because a shake is its jolt) sends `a x y z` in
thousandths of g over the touch socket, about fifty a second while the app
resumes: the reading as the sensor takes it, the force on the panel's axes in
its natural orientation (x right, y down, z out of the glass; Android's y
points up, so it is the one axis the app turns). The app does no other
arithmetic.

The driver hands each reading to the ESP32's own `fos_motion.c`
(`frameos/src/frameos/motion/`, compiled into the runtime through
`panel_motion.nim`: one implementation, never a port) with the rotation its
last picture was drawn at. That makes the picture's gravity, which
`panel_gravity.nim` keeps for `frameos.accelerometer()`, and the four
gestures, `tilt`, `flick`, `shake` and `orientation`, named along the picture
as it is shown. Positions are the picture's own, so while auto-rotate keeps
the picture upright a quarter turn is no `orientation` change; with a fixed
rotation it names the physical turn. Auto-rotation stays the panel's own
`OrientationEventListener` above.

The app's `requestedRotate` is written before the save and cleared on failure;
a failed save (the runtime may still be starting) is retried with a backoff
from 3 s up to 60 s while the physical angle stays put, and again once the
first frame appears (the fixed angle's first save usually beats the runtime).
`width`/`height` in `frame.json` stay the panel's, so the driver's panel hint is
true for the life of the process and the runtime never falls back to an RGBA
canvas.

### The runtime: a native child, no root and no userland

The runtime is an ELF built for Android itself (bionic, NDK clang) and travels
in the APK as a native library, `lib/<abi>/libframeosrt.so`: since Android 10
`nativeLibraryDir` (where the installer puts it, with
`android:extractNativeLibs="true"`) is the one place an app may execute a
binary from. The app runs it from there as a child, and unpacks only the
default scene's picture into its own storage — no `proot`, no rootfs, no
`chroot`, no `su`, no `LD_PRELOAD` shim:

```
<nativeLibraryDir>/libframeosrt.so
  FRAMEOS_ANDROID_DIR=<files>/ao      # frame.bin, only if no region is handed over
  FRAMEOS_CONFIG=<files>/boot/frame.json
  FRAMEOS_SCENES_JSON=<files>/boot/scenes.json
  TMPDIR=<files>/tmp                  # Android has no /tmp
  LD_LIBRARY_PATH=<nativeLibraryDir>  # libssl.so, libcrypto.so
  FRAMEOS_LIBCRYPTO_PATH=<nativeLibraryDir>/libcrypto.so
```

- **The driver is inside the binary.** `generate_driver_sources.py
  --compilation-mode static` writes `src/drivers/drivers.nim` as an import of
  `drivers/androidFrame/androidFrame`, so there is no `drivers/androidFrame.so`
  and no `dlopen`. Static codegen honours the panel-canvas hint the same way
  the shared path does: a driver that says it turns frames itself gets the
  scene as it was drawn plus `renderRotation()`, so this panel's turn stays
  the app's `canvas.rotate` and the runtime does not rotate again.
- **OpenSSL is loaded at run time.** Nim's static-link branch of the OpenSSL
  wrapper predates the 1.1 API that mummy's TLS server uses, so `libssl.so`
  and `libcrypto.so` are built for Android beside the runtime and travel in
  `lib/<abi>/` like it (the installer extracts them, read-only, which Android
  14's dynamic code loading wants); `LD_LIBRARY_PATH` is `nativeLibraryDir`,
  so the dynamic linker finds them by soname, and the cloud key's Ed25519 gets
  `libcrypto` by path.
- **bionic has no `glob(3)`** before API 28, and Nim's `walkFiles` (SSL cert
  dirs, uploaded scene files) calls it: `android-frame/board/glob.c` is linked
  in. It covers what a frame asks for — a directory prefix and a basename
  pattern.
- **Exactly one runtime.** The runtime is the app's direct child, so
  `Process.destroy()` kills it; before every start and in the watchdog the app
  also scans `/proc` for processes whose command line *starts with*
  `<nativeLibraryDir>/libframeosrt.so` and kills them, and restarts when the
  count is not one.
- The watchdog reads `exitValue`, RSS (`/proc/<pid>/statm`) and the child's
  output going silent. That output is **logcat**, tag `FrameOS`: a ring buffer
  in RAM that rotates itself, so no log file sits on the flash. Silence is
  judged against the runtime's own `render:sleep ms=N` line: a scene waiting
  five minutes (Word clock) or a day (Year progress) is not wedged, and
  restarting it every three minutes is what turned a sleeping scene into a
  black or striped screen.
- **Network is Android's, and the runtime inherits it**: it is the app's
  child, same uid and `inet` group, and it resolves names through bionic's own
  resolver — no `/etc/resolv.conf` to write. **HTTPS needs one bundle**: the
  system anchors are named by their old (MD5) subject hash, and OpenSSL 3
  hashes a CA directory by SHA1, so pointing it at
  `/system/etc/security/cacerts` trusts nothing. The app writes those anchors
  as one PEM file (`files/etc/ssl/certs/ca-certificates.crt`) once and the
  runtime loads it (`FRAMEOS_CA_FILE`, `utils/tls_client.nim` `clientTlsContext`); without it
  every cloud call failed with `certificate verify failed`. `Access network
  state` backs the panel's status line; the panel's Network button opens
  Android's Wi-Fi settings.
- There is no proot in the path any more, and nothing runs as root.

### A new frame, from an APK alone

Provisioning is the app's, in `android-frame/src/net/frameos/frame/Provision.java`:
on first start, when `boot/frame.json` is missing, it writes

```json
{"name": "<make and model>", "frameHost": "127.0.0.1", "framePort": 8787, "frameAccess": "private",
 "width": <panel>, "height": <panel>, "device": "android.frame", "rotate": 0,
 "timeZone": "<device>", "assetsPath": "<files>/assets",
 "frameAdminAuth": {"enabled": true, "user": "admin", "pass": "<generated>"}}
```

The admin password is minted on the first start and written into `frame.json`
(as a Pi's setup script generates one), never a constant; the panel shows the
frame's own password, eight characters chosen so they can be typed off the
screen. `frameAccess` is `private` and carries no key: the runtime mints one at
its first start (`frame_access_key.nim`, as it does on a card with no plane) and
writes it into `frame.json`. A frame provisioned by an earlier build is upgraded
once on start — `frameAccess: "public"` becomes `"private"`, and the shared
`frameos` password is replaced by this frame's own. The name is the tablet's
make and model ("Samsung SM-T510") until the owner gives another: without one
the runtime calls a frame by its `frameHost`, and FrameOS Cloud was told
"127.0.0.1". An upgrade replaces that stand-in too, never a name somebody chose
and never a backend's.

The panel size comes from `getRealSize` (the window metrics leave the status
bar out and gave a 1280×752 scene), not from the window. Nothing is downloaded:
the runtime, OpenSSL and the JNI piece all come from the APK. A frame with no
scenes then shows the built-in `system/index` ("No scenes installed yet", its
address to open) — that is the first-run state, not a failure. Everything lives
under the app's storage, so `pm uninstall` leaves nothing behind.

None of it is backed up (`allowBackup`, and the extraction rules for Android 12
and later): not to the owner's Google account, not to a new device over the
cable. A copy restored elsewhere would be the same frame twice, with its keys.
A device set up again is a new frame.

### The first start: scenes, or the cloud

A frame with no scenes is a normal first state, and the runtime shows its
built-in `system/index` then (frame URL, address, network, link state), which
asks for a second device. So the settings sheet, which a first start opens by
itself, is a welcome until there is a scene: how to come back to it, then
**Choose scenes**, **Just the Scene store** and **Link to cloud**. The same
three stay on the sheet later (Scenes: Show all scenes, Install more).

- **Choose scenes** (`ScenePicker.java`) is the scene store's public scenes by
  its shelves, each with its picture and a tick: a whole shelf at once, or all
  of them. "A few to start with" is first and ticked on a frame that has none
  (the flasher's starters of a touch board, `cloud-frontend`
  `starterScenes.ts`). Left out: what needs `linux` or `video`, shell scenes,
  and scenes that wait for a service key. Anybody can publish to the store, so
  a tile says what the scene may do past showing something ("changes frame
  settings", "writes files"): the red tags of every other list of scenes, in
  their words (`SceneStore.ASKS`).
- **A layout comes with them** (one tile, ticked): `Pocket apps`
  (`SceneStore.DEFAULT_LAYOUT`), a thin bar with the time over every scene; a
  tap on it is the list of them, as a home screen. Without one a scene has the
  whole glass and nothing on it leads to the next. Only on a frame with no
  scenes and no layout: one that has either is left as it is.
- **Just the Scene store** installs that one scene, in the same layout, and
  shows it: the rest is installed from there (docs/scene-store.md).
- `SceneStore.java` does the work, all in the app: the listing is
  `/api/store/<version>/repository.json` of the frame's own provider, the small
  covers and the shelves' titles are the listing for frames
  (`/api/store/device/scenes`), each scene its `scenes.json?app=1`, straight
  from the store. They are put behind the frame's own scenes in one save
  (`POST /api/frames/<id>`, the admin page's), the frame's copied as they
  stand. A scene that does not download is counted in a toast; one already on
  the frame is marked Installed. Then the first one picked is shown, under the
  list of scenes when there are several. The store allows an address 240 scene
  downloads in 15 minutes, which is every scene (124 in 2026-12) not quite
  twice.
- Only on a frame nobody else keeps the scenes of: a backend's or the cloud's
  next push would take them away again, so there the sheet says where the
  scenes come from. A frame whose settings on the screen are off
  (`frameSettingsOnScreen`) offers none of it.
- **Layout** (on the sheet from the first scene on) says what the scenes are
  shown in, and Choose layouts is the same page with the store's layouts, to
  tick any number of. One is the default, around every scene (the first ticked
  on a frame that wears none; Make default on another), or none is. It is the
  frame's own choice (docs/scene-layouts.md "On the frame"), the one its settings page and the Scene store's Use make, saved
  as `layout_choice` in `POST /api/frames/<id>`, beside the scenes when the
  layout is new. Not offered where a plane keeps the scenes, which keeps their
  layout too. Of the store's "Device layouts" only Pocket apps is there: the
  rest are about keys a tablet has not.
- **Link to cloud** (`CloudLink.java`) is the runtime's own device flow
  (`cloud/device_flow.nim`) through the routes its admin page uses: `POST
  /api/cloud/connect` with that page's scopes, then `/poll` until it is
  approved and the frame enrolled. The page shows the code, where it is entered
  and a QR with the code in it. The code is a presence code
  (docs/scene-settings.md "Connecting the frame"), so leaving the page any way
  ends a link that is still waiting, and one that was approved but refused a
  place; never a link made. Unlinking is the runtime's frame page (the gear on
  the list of scenes, Managed by), which can link too.

A claim code typed on the portal (`claimToken`) works as on any frame.

### The panel's own settings

A one-finger hold of ~0.9 s in the top-left corner (`ADMIN_CORNER = 140` dp, a
place on the glass, so as large on a dense tablet as on the DPF103; a quarter
of the shorter edge at most) opens a settings sheet over the picture; the same
hold closes it, and so does Done. Nothing on a scene says so, so everything
around the scenes does:

- the sheet's first lines, with the corner drawn, and the sheet always opens
  at its top (the page takes the focus itself: the login on it is selectable
  text, which Android focused, scrolling past those lines);
- the runtime's `system/index` (no scenes yet) has a **Settings** button that
  opens this sheet, and the hold in its bottom band; its frame page (the gear
  on the list of scenes) has **App settings** where other frames have Reboot,
  which an app cannot do;
- Back, which says it in its toast.

The runtime's two buttons reach the app over the touch socket, the one line
that goes that way: `s`. `frameos/app_settings.nim` is the hook, set by the
driver; a frame with no app around it has none, and its buttons are as before.

The upstream four-finger tap does not work on the DPF103's `gslX680`:
the panel sees three fingers, and after any multi-finger gesture the controller
stops reporting until a reboot. Once the hold opens the sheet the app sends the
runtime a cancel, so a scene never acts on a hand meant for the panel. On a
first start (no saved rotation) the sheet comes up on its own ("The first
start" above).

The window is locked to the panel, so the sheet is turned as the picture is
(`Sheet.setTurn`, the same degrees clockwise, the pages that open over the
settings with it): an ordinary view with a
rotation, laid out as wide as the window is tall on a quarter turn, its touches
mapped by the framework. Top left is the picture's too: `inAdminCorner` finds
it in the window from the same turn. What Android draws itself (a toast, its
settings) still lies as the window does.

The sheet holds what only the Android side knows: orientation (Auto, the
accelerometer as before, or a fixed `rotate` for a frame hung on its side),
brightness, night dimming, keep-awake, a status line (scene size, rotate, fps,
input, age of the last frame), the frame page's link with its access key, the
admin login and a QR of that link (the runtime draws it), Updates ("Updating
itself" below), Redraw and Restart
FrameOS through the runtime's
frame API on localhost, whether the frame starts with the device (Android
starts the Home app after a boot and no other, so it says On only while this
app is that, and opens Android's choice), Android settings, and Leave the frame (Settings >
Home: the app is the home screen, so this is the way out). It is all kept in
the app's `SharedPreferences`; a fixed rotation is also saved as frame.json's
`rotate`, because the runtime renders the scene at the turned size. The app
puts its angle back when a picture comes at another one, so a rotation set on
the runtime's own frame page (the gear on the list of scenes) does not last.

Night dimming is on by default, 23:00–08:00, and the sheet changes the hours
or turns it off. Inside the window the app asks for `1/255`; Android clamps a
window's brightness at the panel's setting minimum (`10/255` on the DPF103), so
that minimum is what shows. Leaving the window applies the day brightness and
the framework owns the backlight again. No root and no `su`: the app never
writes `/sys/class/backlight`.

## On a control plane

The frame is a normal local-rendering frame: the plane pushes scenes and
settings, the runtime draws them on the device. Do **not** turn "Render scenes"
on for it (`render_mode: remote`), or the plane renders and the device only
shows pictures — the opposite of what this is for.

**A backend reaches it over its admin API alone.** The app's `frame.json` has
no `mode`, so an adopted row says `rpios`, and `rpios` otherwise means SSH:
until 2026-12-13 every deploy ended in "No SSH private keys available for this
frame". An app runs neither sshd nor FrameOS Remote, so
`frame_has_shell_access()` (the SPA's `isAdminApiOnlyFrame`) answers false for
the display device `android.frame`, whatever keys or Remote flags the row
holds, and the frame is managed like an adopted Buildroot card
(`docs/api-triality.md`, "Admin-API-only frames"). Two things are its own:

- **`rotate` is the frame's to write.** The app saves it once per turn of the
  device, so a deploy never sends it (an older angle would leave the picture on
  its side until the next turn) and a sync never shows it as a conflict: the
  row takes the frame's (`_adopt_frame_written_keys` in `frame_sync.py`).
- **No reboot.** An app cannot restart the device: the runtime logs the verb
  and does nothing. Neither plane's menu offers it, and the backend's route and
  task refuse it. Restart FrameOS works: the runtime exits and the app starts
  it again.

## Releases, versions and updates

The app is `net.frameos.frame`, named "FrameOS Frame" ("FrameOS" alone is the
control panel app's name). Every FrameOS release carries one APK per ABI,
`frameos-<version>-android-armeabi-v7a.apk` and `…-arm64-v8a.apk`, built by
the release's `build-android-frame` job (`android-frame/ci-build.sh`) and
signed in `github-release` with the project's key (`ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASS`, `ANDROID_KEY_ALIAS`; its certificate pinned in
`android-frame/release-cert.sha256`) and, like every asset, with minisign. A
release made without the key ships no APK. Pull requests that touch the app
or the runtime build the armeabi-v7a APK and its App Bundle too
(`android-frame` in `pull-request-tests.yml`), signed with a throwaway key.

The APK's `versionName` is FrameOS's (`2026.12.1`) and its `versionCode`
`yyyy·100000 + mm·1000 + n` (`202612001`), so every release installs over the
one before; the installer extracts the runtime and OpenSSL it carries afresh
with each one. An update is a new APK installed on the device (the app's own
Updates below, `adb install -r`, or a file manager), and an APK signed with
another key installs only after an uninstall, which takes the frame's settings,
scenes and plane link with it. Neither plane can update an Android frame: the
runtime answers the cloud's `notify_update_available` with `unsupported_verb`,
and both planes hide the update action for a frame whose display is
`android.frame` (`isAndroidFrame` in `workspaceSurfaces.ts`).

### Updating itself

The APK a release carries has **Updates** in its settings: Check for updates,
then Install update, which downloads the next release's APK for this device
from GitHub and hands it to Android's installer. Android asks before it
installs (and, the first time, whether the app may install apps at all), keeps
the app's data, and offers to open it again. That Open is how the frame comes
back: Android starts its own launcher in the place of a home app it replaced.

- **Which release** is the runtime's to say: the app runs the runtime in the
  APK as a program, `libframeosrt.so upgrade --check`, which prints as JSON
  what `frameOSUpgradePath` picks (docs/upgrade-stops.md: the newest release,
  or a required stop on the way there) with the target `android-<abi>` and the
  asset's address. As a program and not over its API, so a frame whose runtime
  does not stay up, or whose admin login is off, can still be updated. The ABI
  is the one installed.
- **What may be installed** is Android's to say: only an APK signed with the
  key that signed the one installed, and never an older one. So the download's
  minisign signature is not read again. The app looks at the certificate
  first, for words of its own ("This app is not from a FrameOS release…")
  instead of Android's "App not installed".
- `github/net/frameos/frame/Updates.java` is the section, `UpdateFile.java`
  the one file it hands over. The installer runs in a task of its own: in the
  app's it went with the app as that was replaced, and the "Open" with it.
- Android 7.0 does not know the root certificate of the host GitHub's
  downloads come from (7.1.1 does): there an update is still by hand.

**Not in Google Play's build.** Play allows an app no updates but its own, and
asks about the permission to install packages. `build-bundle.sh` compiles
`play/` (an empty class of the same name) in place of `github/`, takes what is
marked `github` out of the manifest, and refuses a bundle whose APKs still ask
for the permission.

### Google Play

The listing, the forms and what is left to do: `docs/android-frame-play.md`.

Every release also builds Play's App Bundle (the `build-android-bundle` job):
both ABIs in one `.aab`, from the runtimes the two APK legs built (handed
over as `android-runtime-<version>-<abi>` artifacts, never published), with
the APKs' `versionName` and `versionCode`. It is signed with the **upload
key** (`ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEYSTORE_PASS`,
`ANDROID_UPLOAD_KEY_ALIAS`, `frameos-upload` when unset) and kept as the run's
`play-bundle-<version>` artifact, not a release asset: it installs through
Play alone, and the owner uploads it in Play Console. Without the upload key
it is built and checked with a throwaway key and not kept. The job is
`continue-on-error`: a bundle that fails neither fails the release nor holds
back the cloud deploy that waits for a successful one, so a release without a
`play-bundle` artifact is read in that job's log.

Play signs what it ships with the **app signing key** it holds (Play App
Signing), and that is the release key itself, given to Play once, before the
first upload, with Play Console's "Export and upload a key from Java
keystore". An APK from Play and one from GitHub are then the same app to
Android, and a frame moves between them without an uninstall; a key Google
generated would make them two apps. The upload key only proves an upload is
ours, and Play replaces it on request.

Before it signs, `build-bundle.sh` checks what Play makes of the bundle:
`bundletool build-apks` generates the APKs as Play's servers do, none may say
`extractNativeLibs="false"` (the runtime is executed from `nativeLibraryDir`;
bundletool's default stores the libraries uncompressed and says false from
Android 6, and `bundle-config.json` turns that off), and every ABI's runtime
must be in one of them. It ends by printing the signing certificate's SHA-256
in the form Play Console shows the upload key's (App integrity), to compare.

## Building it

`android-frame/ci-build.sh armeabi-v7a|arm64-v8a` builds one ABI's runtime and
APK on a Linux x86_64 host that has Nim 2.2.4, pnpm, a JDK, the NDK r26d
(`ANDROID_NDK_ROOT`) and the SDK's build-tools (35 or later, for
`zipalign -P 16`) and `platforms;android-36`
(`ANDROID_HOME`): what CI runs. On another host the runtime builds in an image
that has the same:

```sh
cd android-frame
docker build --platform linux/amd64 -t frameos-android-build \
  -f Dockerfile.android-runtime .

./build-runtime-android.sh armv7   # → out/frameos-android-armv7 (+ .libssl.so, .libcrypto.so)
./build-runtime-android.sh arm64   # → out/frameos-android-arm64

./build.sh armeabi-v7a             # → out/frameos-frame-armeabi-v7a.apk (runtime + OpenSSL + the JNI lib)
./build-bundle.sh                  # → out/bundle/app.aab (both ABIs, Play's format)
```

`build-runtime-android.sh` rsyncs the tree to `../../.build` (outside the
repo, or `ANDROID_BUILD_DIR`) and runs `build-runtime-inner.sh` there, in the
image or, with `ANDROID_RUNTIME_NATIVE=1`, on the host. It builds QuickJS and OpenSSL for the ABI there, and then runs
`nim c --os:android --cpu:<arm|arm64> --cc:clang` with
`-d:useMalloc -d:ssl -d:nimNoGetRandom`. For armv7 it passes
`-march=armv7-a -mfpu=vfpv3-d16 -mfloat-abi=softfp`: the armeabi-v7a ABI is
softfp, which is part of what proot hid and what costs the pixie float path.
The result is a stripped PIE ELF (32-bit ARM, interpreter
`/system/bin/linker`), about 33 MB with the repo scenes and web assets in it.

`build.sh` needs those files in `out/` (or `FRAMEOS_RUNTIME` /
`FRAMEOS_LIBCRYPTO` naming another build), signs with
`ANDROID_KEYSTORE` or a throwaway key kept beside the sources
(`.debug.keystore`, so a rebuild installs over the last one), and leaves only
the APK. It puts the runtime and OpenSSL in the APK as
`lib/<abi>/libframeosrt.so`, `libssl.so` and `libcrypto.so`, which the
installer extracts into `nativeLibraryDir` (the only place Android 10 and
later execute and load code from). `aapt2 link` sets
`--min-sdk-version 24 --target-sdk-version 36`: Play has taken only target 36
for new apps and updates since 2026-08-31. `javac` and `d8` compile against the
newest platform's `android.jar` (`ANDROID_JAR` overrides), not the API 24 one,
so `SharedMemory`-era classes are on the classpath while old devices still get
the old path.

`build-bundle.sh` is Play's artifact, no Gradle: `aapt2 link --proto-format`
gives the module (`resources.pb`), `bundletool build-bundle` wraps it (with
`bundle-config.json`), the APKs Play would make of it are checked (section
"Google Play"), and `jarsigner` signs it with the upload key (`ANDROID_KEYSTORE`,
`ANDROID_KEYSTORE_PASS`, `ANDROID_KEY_ALIAS`; the `.debug.keystore` is for a
local check only). `BUNDLETOOL_JAR` names `bundletool-all-<version>.jar`
(the default looks in `~/Library/Caches/frameos`). Both ABIs go in one bundle
and each carries its own OpenSSL — that is why the libraries are no longer
assets: an AAB's `assets/` is shared by every ABI. `bundletool validate`
passes, and the universal APK built from the bundle installs and draws on the
DPF103 (API 25). Its `versionName` and `versionCode` are the APK's, from the
one rule both scripts source (`app-version.sh`): Play refuses a code it has
seen, so a bundle uploads once per release.

## Running it on an emulator

`/system/bin/linker` and one ABI per APK: an armeabi-v7a APK needs a 32-bit
guest. **An Apple Silicon host cannot do that**: the emulator refuses a 32-bit
guest (`CPU Architecture 'arm' is not supported by the QEMU2 emulator`), and
the older emulators that pass that check die in their TCG on macOS
(`mprotect failed`). The functional checks therefore run the **arm64** build on
the arm64 API 24 AVD (`frameos_api24`, 1280×800), with the armeabi-v7a build
checked as an ELF and left for the live frame.

Headless, without the app (the driver falls back to `frame.bin`):

```sh
adb -s emulator-5556 push out/frameos-android-arm64 /data/local/tmp/frameos
adb -s emulator-5556 push out/frameos-android-arm64.libssl.so /data/local/tmp/lib/libssl.so
adb -s emulator-5556 push out/frameos-android-arm64.libcrypto.so /data/local/tmp/lib/libcrypto.so
adb -s emulator-5556 shell 'chmod 755 /data/local/tmp/frameos; mkdir -p /data/local/tmp/ao'
adb -s emulator-5556 shell 'cd /data/local/tmp && LD_LIBRARY_PATH=/data/local/tmp/lib \
  TMPDIR=/data/local/tmp/tmp FRAMEOS_ANDROID_DIR=/data/local/tmp/ao \
  ./frameos > /data/local/tmp/frameos.log 2>&1 &'
adb -s emulator-5556 forward tcp:8787 tcp:8787
```

With the app, `frame.bin` is not used at all: the app owns the ashmem region
and serves its fd on `@frameos-shm`.

`frame.json` on such a run: `device: "android.frame"`, `width`/`height` equal to
the screen, `frameHost: "127.0.0.1"`, an admin password, and an `eventMap` for
edge swipes if the frame should change scenes from the screen:

```json
{"eventMap": [
  {"event": "edgeSwipe", "match": {"edge": "bottom"}, "emit": "sceneSwitcher", "as": {}},
  {"event": "edgeSwipe", "match": {"edge": "top"},    "emit": "sceneSettings", "as": {}}
]}
```

## Known limits

- **Sound plays while the app is on screen**, which a frame is: there is no
  foreground service of type `mediaPlayback` (its permission, a Play Console
  declaration and a media notification), so Android may stop a radio once the
  frame app is closed or another app is in front for long. No microphone
  either: an `android` input needs `RECORD_AUDIO`, asked at run time. Both
  are in docs/audio.md "Next".

- **No 32-bit ARM emulator on Apple Silicon** (above): the armeabi-v7a build is
  verified as an ELF and on the live frame, not in an emulator here.
- **A scheduled scene switch can wedge the runtime.** Seen on the DPF103
  (2026-11-28 02:30 and 04:20): the scheduler switched away from a running
  animated scene (`event:setCurrentScene` origin `schedule`, then
  `event:open` of the new one) and the runtime wrote nothing for 180 s; the
  app's watchdog restarted it, and the same scene then rendered in under a
  second. The sleeping-scene case is fixed (the watchdog's deadline is
  `render:sleep ms=N`), this one is open: the last line before the silence is
  the new scene's `event:open`.
- The frame API save (`POST /api/frames/<id>`) needs the admin session until a
  driver-origin path exists; the app keeps it and re-logs in on a 401. The
  runtime writes `frame.json` itself, into the app's storage.
- The panel's settings live in the app, not in the runtime: a fixed rotation
  overrides what a control plane writes to `rotate` on the next start (Auto
  leaves it alone), and Wi-Fi is Android's — the runtime has no NetworkManager
  or wpa_supplicant, so its frame page shows no Wi-Fi block. The panel sheet
  links to Android's own settings instead.
- The emulator (run it with `-gpu host`) and Block Drop's 0.03 s interval give
  about 32 fps in the app; the driver's copy is 0.1–1 ms. With
  `-gpu swiftshader_indirect` the emulator window can lose its
  `DisplaySurfaceGl` and go grey while the guest framebuffer is still fine.
- The runtime lives in `lib/<abi>/` (nativeLibraryDir) with
  `android:extractNativeLibs="true"`, the only place Android 10 and later let an
  app execute a binary from. Executing it from the app's own storage, which is
  what this did up to Android 9, is refused there (`avc: denied … execute`).
- **targetSdk 36 and the `landscape` lock on large screens.** Android 16
  ignores `screenOrientation`, `resizeableActivity` and aspect-ratio limits
  for an app targeting API 36 where the smallest width is 600dp or more
  (tablets, an unfolded large foldable). The window-is-the-panel design
  expects the panel's own orientation, so the manifest sets Android's
  temporary opt-out on `<application>`,
  `android.window.PROPERTY_COMPAT_ALLOW_RESTRICTED_RESIZABILITY`: such a
  screen keeps the lock, in compatibility mode as before. Phones (the Razr+
  inner screen is 411dp) and the DPF103 (API 25) never reach the rule. The
  opt-out is not honored for an app targeting API 37, so that move needs a
  frame that follows the window's orientation. Not yet seen on a 600dp
  Android 16 device.
- **16 KB page sizes are linked for, not run on.** Every ELF here is linked
  with `-Wl,-z,max-page-size=16384` (the runtime, `libframeosshm.so`, OpenSSL)
  because Play requires it of an app targeting Android 15+, and
  `check-page-size.sh` fails `build.sh` and `build-bundle.sh` when a library in
  what they made is aligned for less (a 4 KB one loads on a 4 KB device all
  the same, so nothing else would notice). The devices at hand report 4 KB
  pages (`getconf PAGESIZE`), so a 16 KB boot was not run (2026-12-02).

## What Android does not do

The Linux frame's host half is gated out with `when defined(android)`, because
there is no init, no root and no Wi-Fi daemon:

- **Network backend, boot hotspot and link watchdog** (`portal.nim`:
  `ensureNetworkBackendReady`, `checkNetwork`, `startAp`/`stopAp`,
  `startLinkWatchdog`, `connectToWifi`): the app owns the radio. The portal's
  Wi-Fi page refuses, and the panel's Network button opens Android settings.
- **Self-upgrade**: `frameos upgrade` and `POST /api/upgrade` answer "this
  frame updates with its app" (HTTP 409), the cloud's
  `notify_update_available` `unsupported_verb`; `/api/upgrade/status` never
  checks GitHub. The APK carries the runtime (the section "Releases, versions
  and updates").
- **`setup`, `driver-setup`, `privileged-worker`**: not available; the app
  configures the frame and writes `frame.json`.
- **Writers of `/dev/fb0`** (`loading_mark_panel.nim`, `cursor_panel.nim`) and
  the glibc allocator tuning (`mallopt`, `malloc_trim` in
  `frameos/utils/memory.nim`): no framebuffer, and bionic is not glibc.
- **The frame page's system steps** (`frame_settings_linux.nim`): rotation and
  scale work, Wi-Fi has no block, and `settings_apply` queues no timezone or
  samba-mount job (`/etc/localtime`, `/etc/fstab`, apt, systemd). Reboot from
  the page is a no-op (`rebootSystemDetached`).
- `frame.bin` under `$FRAMEOS_ANDROID_DIR` is the fallback when no region is
  handed over (headless runs); with the app the picture is ashmem only.

## Tests

`backend/app/drivers/tests/test_devices.py` pins the device → driver mapping
(the driver alone, no evdev). `frameos/src/frameos/tests/test_panel_motion.nim`
is the accelerometer bridge, `drivers/androidFrame/tests/test_sound_link.nim`
the sound's lines (the plays, the reports, the volume both ways), and
`test_sound.nim`'s "a source shaped elsewhere" holds the app's core to the
runtime's (the rules' own tests are `fos_motion.c`'s, in
`embedded/esp32/main/tests`). The `android-frame` job of
`pull-request-tests.yml` builds the APK on every pull request that touches the
app or the runtime.
