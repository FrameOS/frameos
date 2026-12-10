# `frameos.linux`: programs and packages on a Linux frame

A JavaScript app on a Raspberry Pi can run a program and install a package:

```ts
const out = frameos.linux.run(['uptime'])           // { code, stdout, stderr, timedOut, truncated }
const pkg = frameos.linux.install(['chromium'])     // { ok, code, output } or { ok: false, error }
const where = frameos.linux.which('chromium')       // '/usr/bin/chromium' or null
```

It is how a scene does what only a Linux computer does, without a built-in app
for each program: the **Chromium Screenshot** sample is a JavaScript app on it
(below). The code is `frameos/src/frameos/linux_door.nim` (the door) and
`jsLinux` in `js_runtime/app_runtime.nim` (the native and its grant).

## Not the standard library

`frameos.fetch`, `frameos.videoFrame` and the rest work, or answer, on every
host. `frameos.linux` does what only a Linux frame can, so it is a namespace
of its own, there only where it does its work:

- On a Linux frame it is added to `frameos` after the app prelude, from text
  of its own (`LinuxDoorJs`). The prelude, and the prelude's bytecode in the
  ESP32 image, know nothing of it.
- On an ESP32 and in the wasm runtime (the editor's preview, a board rendered
  on its plane, a virtual frame) it is not compiled in, and
  `frameos.linux` is `undefined`. An app checks for it
  (`if (!frameos.linux) throw new Error('Linux frames only: ...')`) and that
  throw is the picture the scene shows there.
- A new power for Linux frames goes here, not on `frameos`: one more op of
  `jsLinux`, one more member of the namespace's row in `docs/frameos-api.json`.

## Who may use it

**The grant is `"shell"`**, the permission the built-in Chromium screenshot and
RTSP snapshot apps already carry. A JavaScript app has it only when its
config.json `permissions` lists it (`shellGrantFromConfig`, the strict reading
of every grant). An app without it is refused at the first call, and nothing
runs.

The planes write that list from the code, like every other permission: any use
of `frameos.linux` is `"shell"`. The SPA's `sceneAccess.ts`
(`linuxCallPattern`), the backend's `panel_code.py` (`_CODE_CALLS`) and the API
table (the `linux` row's `permission`, held to `sceneAccess.ts` by
`generate_frameos_api.py`) all read it so, and the cases are in
`docs/scene-access-fixtures.json`. From there, what already holds `"shell"`
holds this:

- **A cloud never sends such a scene.** The store flags it `shell`, every
  cloud assignment refuses it (`scene_not_allowed`), and the frame's own guard
  on what a cloud sends (`cloud/scene_guard.nim`, at the transport and again at
  load) refuses a payload holding an app that asks for `"shell"`, reading the
  same file the grant is read from.
- **The Scene store on a frame installs none.** The store's listing for frames
  leaves out what is flagged `shell`, and `panel/scenes` on both planes refuses
  a red permission (`needs_owner`).
- **The frame's screen never widens to it.** `panel/code` on both planes
  (`needs_owner`) refuses a save that adds `"shell"` to what the saved scene
  had.
- **A template is not offered where it cannot run.** One whose scenes ask for
  `"shell"` is the need `linux` (`sceneNeeds.ts`), and
  `templateCompatibilityForFrame` offers it to no ESP32 and no cloud-managed
  frame.

## When the frame shuts it

Whatever an app asks, every call throws while:

- **Local network access is off** (a cloud-managed frame, `docs/lan-access.md`).
  The frame's guard holds every request the runtime makes, and pins a URL a
  built-in app hands to a program (`spawn_guard.nim`). A program an app runs
  makes its own connections, which nothing could hold, so the door is not
  open there at all. (A cloud does not send such a scene anyway: this is for a
  scene that was on the frame before it was linked.)
- **FrameOS runs as root** and the owner has not accepted that at the panel:
  the `shellApps` scope of the local-access ceremony, the same yes the
  Chromium screenshot app asks for before it runs its browser as root
  (`storedAllowShellApps`). A program runs as the runtime's user; every
  release image since 9.4 runs it as `frameos`.

The words are `DenyRefusal` and `RootRefusal`, and the app's throw paints
them as its picture.

## `run(argv, { timeout, input, maxOutput })`

- `argv` is the program and its arguments, handed to exec as they are: **no
  shell reads them**, so `$HOME`, `;`, `*` and `` `id` `` reach the program as
  those characters. The program is a name found on PATH or a path; a name is
  never resolved through a symlink (a multi-call program such as coreutils or
  busybox is told what to be by its name). At most 256 arguments, 64 KB.
- `timeout`: seconds, 60 unless said, 1 to 1800. A program past it is stopped
  (TERM, then KILL): `{ code: -1, timedOut: true }`.
- `input`: written to its stdin, at most 1 MiB; stdin is closed after it.
- `maxOutput`: the bytes kept of stdout and of stderr, 65536 unless said, up to
  1 MiB. A program that writes more is stopped: `truncated: true`.
- `{ code: -1, error }` when it never started (no such program, no argv, an
  argument with a NUL in it).

The child is started through `utils/process.nim` (`runProcessPiped`), the
runtime's one way to start a process: serialized spawns, monotonic deadlines,
bounded pipes.

**A program given a URL.** The door gives an app nothing of `spawn_guard.nim`:
the app checks a URL it hands on, at least that it is `http://` or `https://`.
A `file:` URL would put the frame's own files on its panel, and a value that
starts with `-` would reach the program as one of its options (the sample's
`get()` refuses both). The private-network deny needs no pin here: the door is
shut while it is on.

## `install(packages, { timeout })`

Through the package manager the frame has: `apt-get install -y` on Raspberry Pi
OS, as root or through `sudo -n` (never a password prompt), the way the
Chromium screenshot app installs its browser and a deploy installs ffmpeg for a
scene that plays video. A package already installed is skipped (`dpkg-query`);
when the install fails, `apt-get update` runs once and the install again.

- Each name must be a Debian package's (lowercase letters, digits, `+ - .`,
  starting with a letter or digit): never an option, never two words.
- `timeout`: seconds, 1800 at most and unless said.
- `{ ok, code, output }` with the package manager's last 16 KB, and `error`
  when it failed. A frame without `apt-get` (a Buildroot image, whose
  software is its image's) answers `{ ok: false, error }`.

Under `-d:testing` no package is installed (`linuxDoorInstallHook`), and the
door is shut unless a test opens it (`linuxDoorOpenInTests`): no suite that
loads every sample runs a browser it finds on the machine.

## `which(name)`

The path `run` would start for `name`, or `null`.

## Every call waits

The calls block the thread that renders, as `videoFrame` and the built-in apps
that run programs do. An install takes minutes: put it in `init()`, which runs
once at the scene's start, and keep `get()` to what a render needs.

## The Chromium Screenshot sample

`repo/scenes/samples/Chromium Screenshot` is one app (`screenshot`, `app.ts`)
that asks for `"shell"` and `"files"`:

- `init()` finds a browser by its three names (`chromium-headless-shell`,
  `chromium-browser`, `chromium`) and installs one when there is none.
- `get()` checks the URL (http and https), the memory (the built-in app's
  1 GB and its words, unless `disableLowMemoryCheck`), makes a private folder
  (`mktemp -d`), runs the browser with its own `--screenshot` at the panel's
  size (`--virtual-time-budget=5000`: the page's timers run ahead five
  seconds), loads the picture (`loadAssetImage(path, { storage: "files" })`)
  and removes the folder. `persistSession` keeps the browser's profile in
  `~/.cache/frameos-screenshot`; without it the profile is in the folder and
  goes with it. As root (accepted at the panel) it adds `--no-sandbox`, as the
  built-in app does.
- Any key takes the picture again (`onEvent`), and a failure is the app's
  throw, painted.

It needs neither Python nor Playwright: Chromium's own screenshot is enough for
one page. What the built-in app does that the sample does not is the gate on
the hosts a page reaches while Local network access is off, because the door
is shut there. The built-in app stays, for the graphs that use it.

## Tests

- `js_runtime/tests/test_linux_door.nim`: the grant, argv with no shell, the
  exit code, stderr and stdin, the timeout and the output cap, package names,
  and both ways the door is shut.
- `tests/test_screenshot_scene.nim`: the sample through the interpreter with
  a fake browser on a PATH of the test's own.
- `tests/test_repo_scenes_esp32.nim` renders the sample with no
  `frameos.linux` (`linuxDoorOffered = false`, as a board) and holds it to its
  "Linux frames only" picture; the wasm differential renders it the same way.
- `cloud/tests/test_hub_verbs.nim`: a cloud's `set_scenes` with such an app is
  refused.
