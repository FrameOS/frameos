# FrameOS greenfield: the runtime we would build today, and the way there

*Written 2026-12-03 at ee24e9486 to answer: "looking at just the frameos
application itself, if I were to greenfield it and expect to end up in a
similar place (React Native for microcontrollers, loads of apps, layouts,
fast real-time rendering everywhere where possible, highly optimized for
binary file size), what different decisions would you take?" The owner
answered the same day: mostly agreed, no compressed binary, and the flash
layout not decided. Rewritten 2026-12-19, at v2026.12.6, around what is
built. "Where it stands" says it in one table. Part 1 is the end state,
each decision with what is done and what is left; part 2 is the steps, a
finished one in a few lines, an open one in full. "Baselines" at the end has
the numbers the steps are measured against. A finished step's measurements
are in the doc it names; this page keeps the result and where it lives.*

## Where it stands (2026-12-21, v2026.12.6 and step 4 after it)

| Step | State | |
|---|---|---|
| 0.1 The decisions | taken | C, gradually and only for space or speed; the Defect for now; the retained tree. "A UI is an SVG" revised by 4.4: a UI is a display list |
| 0.2 The freeze | done | AGENTS.md, "Where the runtime is going" |
| 0.3 Baselines | done | "Baselines", at the end |
| 0.4 Compiled scenes deleted | done | 2026.12.0, #1239 |
| 1.1 A scene that is one app | done | #1268 to #1316; 108 of the samples |
| 1.2 Fields declared once | not taken | #1241 closed; how is open |
| 1.3 Typed config values | in part | the editor and the AI write them typed (#1266); the samples keep text |
| 1.4 Shared packages | not started | sized |
| 1.5 A bytecode cache on the device | not started | measured on a host |
| 1.6 The program from the plane | settled | by 1.7: no program is made anywhere |
| 1.7 The graph's runtime off the device | done | an interpreter in JavaScript (#1373): −143 KB with what followed |
| 2.1 `app.config`, `app.state`, `app.frame` as plain objects | done | #1261 |
| 2.2 Options read off the JS object | done | #1261 |
| 2.3 Images as QuickJS class objects | not taken | goes with 3.6 |
| 2.4 Events typed inside the device | in part | input as values (#1275); a listener's payload and the other events' are JSON |
| 2.5 The C↔Nim entry points without JSON | in part | input as `fos_input_t` (#1275); palette, colours, keyboard layout and event map stay JSON |
| 2.6 One description of the API | done | `docs/frameos-api.json` (#1258) |
| 3.1 Measure, then decide | in part | the system runtime's arena (256 KB); a runtime per scene not measured |
| 3.2 The system runtime | done | #1240; its bytecode is not read in place |
| 3.3 The switcher as a system app | done | #1240, −3,120 B |
| 3.4 The settings and the frame page | done | #1386, −40,144 B |
| 3.5 The status screen | done | #1386, −15,056 B |
| 3.6 Per-scene heaps | not started | |
| 3.7 Native allocations that can fail | not started | |
| 3.8 A frame arena | measured, not built | the heap calls a frame counted: a tap 374 → 367, a scroll 1,240 → 411 (the display list, kept scratch); after a full bench run the largest PSRAM block is 65 to 81 % of what is free on five boards (2026-12-21): no arena |
| 4.1 Typed style | done | the classes read in C (#1324), kept by content (99 % hits, 2 % of a fresh layout); the layout's output carries numbers (4.4) |
| 4.2 Component state | done | React's hooks, `useEffect` and context (#1283, #1413), every app's with the tree (4.7), in the scene guide and the declarations |
| 4.3 The retained node tree | done | reconciled by key and place (#1283); relayout boundaries (#1413; on the SenseCAP a Calculator key's layout 3.9 → 3.4 ms, 2026-12-21); one node per element, no fiber (#1433); every app's (4.7); refs to nodes, set from the layout before the effects (2026-12-20), in the scene guide (2026-12-21) |
| 4.4 A display list | done | the layout emits items, no SVG between it and the rasterizer; damage from the items by identity; a render dropped for a press; a drawing's kept frame a list too; +27.0 KB on the image after its cut (2026-12-20, `docs/esp32-image-size.md`); a drawing parses only what changed since the frame a kept frame holds (2026-12-21) |
| 4.5 Layers | done | a box that scrolls is a ring of rows while it moves, a scroll a copy (#1446, #1450), one move a frame (2026-12-20); a box that moved (a window dragged, a popup, a `translate-*`) is a copy of its pixels, its frame included, and what it uncovered its damage; a window's drag runs its `Placed` alone and its press no `get()`; on the Advance 7.0" a window drags at 7.3 fps (3.6 on main before, 2.3 on 2026.12.6), one too big for the desk at 6.2 to 7.0 (1.7); the scene list's pieces a component a scroll runs alone; the DVD logo drawn from kept coverage, its shapes taken from the parse before (2026-12-21). Left: a list's first drag on an ESP32 draws its rows as they come (15 fps on the SenseCAP, 30 to 40 after) |
| 4.6 Motion without `get()` | done | Tailwind's transforms, transitions and animations, run by re-laying the last tree a frame (#1413); `origin-*` (2026-12-20); no `style` object (classes are the one way to style); the glide stays on the UI's timer (no frame to gain) |
| 4.7 Retire the old path | done | one reader for every app, the classic walker gone (#1438); the tree every app's, the memo() slots and signal() splices gone (2026-12-19); the UI's SVG emit, pixie's kept parses, `scrollDamage` and the SVG node's UI fields gone (2026-12-20) |
| 5.1 One host | not started | |
| 5.2 The Pi's system agent in its own process | not started | |
| 5.3 Settings as one table | done | `embedded/esp32/settings-store.json`, −5,312 B |
| 5.4 The device agent in C on both | not started | |
| 5.5 The engine's Nim in C | four modules, then where a UI's boxes go (2026-12-26, with the image back at 94.6 %) | −24,368 B, then −1,888 B; no port for its own sake (0.1) |
| 5.6 The last Nim module out | not planned | 0.1 |
| 5.7 Shared rules from the wasm build | not started | |
| 6.1 Drivers as data | in part | the runs as tables (#1311, −4,064 B); the quirks are left |
| 6.2 `/state` off SPIFFS | in part | a board flashed new has LittleFS (`main/fos_state_fs.c`); the ones in the field keep SPIFFS until there is a migration |

### The image

Source: the release asset `frameos-2026.12.6-esp32-s3-generic-size.json`,
and for what it does not split, the linker map of a build of the same
3,242,160 bytes. The slot is 3,604,480 B, the 90 % line 3,244,032 B.

| | v2026.11.17 (this page's start) | v2026.12.5 | v2026.12.6 |
|---|---:|---:|---:|
| App image | 3,401,008 | 3,513,952 | **3,242,160** |
| Share of the slot | 94.36 % | 97.49 % | **89.95 %** |
| Against the 90 % line | +156,976 | +269,920 | **−1,872** |
| Free in the slot | 203,472 | 90,528 | 362,320 |

The image grew 112,944 B from this page's start to v2026.12.5 (TLS 1.3
+27,776, the retained tree +10,176, the calls an app paints with (#1307),
new boards). v2026.12.6 took 271,792 B off, the largest drop of any
release. Each row below is its PRs' own number, measured against main when
they merged; the last row is what is left of the release's total.

| What | Step | Bytes |
|---|---|---:|
| Graphs on an interpreter in JavaScript (#1373), the scene host without nodes (#1379), the scene reader's own strings and numbers (#1377), the code nodes' time helpers in JavaScript (#1378), the interpreter's bytecode deflated (#1382), the link order (#1384) | 1.7 | −143,392 |
| The switcher (#1240), the settings with the frame page and the status screen (#1386) as system apps | 3.3–3.5 | −58,320 |
| `input_state` (#1322), the class reader (#1324), the dispatcher's rules and a UI's events (#1386) in C | 5.5 | −24,368 |
| Nim's error flag a word and zeroing GCC can see (#1397), five -Os passes off in cold code (#1398, #1403), ESP-IDF's calls through veneer island d (#1399), the link order (#1400) | none | −72,704 |
| The rest of the release, net (the e-paper waveforms, #1248, +17.5 KB among it) | | +26,992 |

What that says of the estimates:

- **1.7**: −143 KB, inside the −120 to −165 KB of decision 3, with no stored
  scene lowered.
- **3.3 to 3.5**: −58 KB where decision 2 expected −15 to −45. The bytecode
  is deflated in the image (the settings' 42.0 KB is 21.3 KB), which the
  estimate did not count. The price is elsewhere: a 256 KB arena of PSRAM,
  and on the E1002 the first settings open after a boot takes 2,969 ms
  against the Nim's 1,396 (docs/system-apps.md "What it costs").
- **5.5**: each module ported came out 21 to 37 % smaller. What reads and
  builds JSON stays the size it was.
- **Nim's own overhead**, which this page first called out of reach from
  Nim, gave 48 KB to a header appended to `nimbase.h` (#1397), the
  generated C untouched. What a port to C would still save is smaller by
  that.
- **The margin** is 1,872 B under the line: the next feature crosses it
  again unless something pays for it.

### The goals ("How we know we are there", part 2)

| Goal | State |
|---|---|
| One native language on the device, and one engine host | not a goal by itself any more (0.1); two hosts still (5.1) |
| No JSON inside the device | input is values (2.4, 2.5); events, state and the C shell's 1,255 cJSON calls are JSON |
| The system UI is JavaScript bytecode in its own runtime | **holds** (3.2 to 3.5) |
| A scene is a module with a manifest, sharing packages; the device keeps the bytecode it compiled | in part: a scene can be one app (1.1); no packages (1.4), no cache (1.5) |
| A tap re-runs the components whose state changed and repaints the nodes that changed; a render under way is dropped for it | **holds** on an ESP32: every app (4.2, 4.3), the items that changed (4.4), a render dropped for a press before it draws (4.4); a Pi's runner does not drop |
| What moves between two states moves without JavaScript | **holds** for what classes declare (4.6): a transition, an animation; a window dragged moves on a signal of its own and as a copy (4.5); a moved box is drawn again from kept coverage, not blitted |
| A scene that runs out of memory stops alone, on every board | no (3.6) |
| The image under the 90 % line with every feature, uncompressed and executed in place | **holds**, by 1,872 B (v2026.12.6) |

## The owner's decisions

- **Binary size is the first objective** (2026-12-04): a step is judged by
  the ESP32 image first. The 90 % line is a target, not a reason to cut a
  feature (2026-12-02: Bluetooth on the 8 MB image stays).
- **C, gradually** (2026-12-04): Nim shrinks by replacement, never by a
  line-by-line translation, and may stay where its checks keep code safe (a
  reader of bytes the frame did not make). **A port is made for what it
  gains** (2026-12-19): where it makes the image smaller or the frame
  faster, never only to change the language. At 90 % of the slot no port
  starts for its own sake (pixie in C, for one), and when room is needed the
  more obvious wins come first. Looked at again if the image reaches 95 %.
- **A Defect stays catchable** (2026-11-18: "not crashing everything is
  more important than ever with the windowed desktop modes"): code that
  keeps Nim keeps it, and a part moved to C answers what stands in for it
  when it moves.
- **QuickJS keeps its Unicode tables and its built-ins** (2026-11-18,
  2026-11-24).
- **No compressed binary, and no code or rodata inflated into PSRAM**
  (2026-12-03, and #1208: "PSRAM is precious"). The flash layout itself is
  open (decision 8).
- **Size work stays where a reader can follow it**: a header over Nim's
  output (#1397), the link order, veneers; never a rewrite of the generated
  C (#1211, "too magic") or of vendored drivers after they are copied
  (#1209: "I'd rather update the drivers than hack them after").
- **Tailwind classes are the one way to style** (2026-10-25).
- **A retained tree with React's components and hooks**: "no vdom, no
  hooks, no reconciler" taken back (2026-12-08). "A UI is an SVG" stands
  until 4.4.
- **A graph stays runnable on the frame** (2026-12-12, 2026-12-16): run as it was sent,
  on an interpreter in JavaScript, never lowered to an app; the diagram
  stays an editor format.

# Part 1: the end state

## What the runtime had found

Six months of measuring had taken the runtime to a destination it was not
built for: the unit is a JSX app (of 163 samples on 2026-12-03, 111 were one
TSX app wired into `render/image`); one task owns all scene work and
everything else queues for it (the ESP32's render task, since the HTTP-task
crash of 2026-10-26); the panel buffer is the canvas, in the panel's own
format; and a small native mechanism carries the policy in JavaScript (the
web reader: a 4.3 KB slimmer, the rules in the Browser's JavaScript). What
was hard was the layers of earlier stages under that destination: Nim app
pipelines, the node graph as the scene, SVG as the language between layout
and rasterizer, a C shell and a Nim runtime that each grew a device agent.
A greenfield starts from the destination.

## 1. The native side in C, one codebase for the Pi and the ESP32

**Where it is.** Nim is 1,263,908 B of the 3,242,160-byte image (39 %); it
was 1,495,625 (44 %) on 2026-12-03. Of today's, about 55 KB is C in the same
archive, 84 KB JavaScript bytecode (the system apps 39.7 KB, the graph
interpreter 27.7 KB, the app prelude 17.0 KB) and 61 KB the font, so the
code Nim writes is about 1.06 MB, from about 1.4 MB. Code removed took it
down (the graph's runtime, the screens written in Nim), and Nim written
smaller (#1397, the cold flags), not translation:

| Nim in the image | v2026.11.17 | v2026.12.6 | |
|---|---:|---:|---|
| pixie (the rasterizer, the SVG reader, the codecs, the fonts) | 348,189 | 326,203 | not ported (0.1); smaller by #1397 |
| `js_runtime`, of it `app_runtime.nim` | 192,750 (148,215) | 211,327 (169,031) | **grew**, +18 KB in v2026.12.3: the calls an app paints with (#1307), `frameos.measure` (#1286), 2.1's views (#1261); then the graph's one native (#1373). 16,960 B of `app_runtime.nim` is the app prelude's bytecode |
| `utils` | 166,298 | 150,074 | the status screen went to bytecode |
| `ui`, its C counted (`fos_style.c` 6,151, `fos_ui_events.c` 13,447) | 108,115 | 92,893 | the class reader and the event rules in C |
| The graph | 180,383 | 85,465 | `interpreter.nim` 46,498 (the scene host now: layouts, holes, rhythm, routing, keys), the interpreter's deflated bytecode 27,683, `apps` / `values` / `spool` 11,284 |
| The built-in scenes, the status screen among them | 80,035 | 44,467 | the system apps' deflated bytecode 39,676, `frame_page.nim` 4,791 |
| The C↔Nim boundary (`embedded_main`, `embedded_runtime`, the glue, `embedded_scene`) | 74,620 | 70,872 | goes with step 5, if step 5 is taken |
| `event_loop`, `input_state`, `single_scene_host`, `scene_rhythm`, their C counted | 70,625 | 59,529 | |
| The stdlib and the packages | 137,702 | 95,162 | jsony, `std/xml`, `std/deques` and chrono's formatting out; #1397 |
| The font | 61,135 | 61,135 | decision 8 |

Around it: QuickJS 360,624, the C shell 288,257, the display drivers
103,461, and ESP-IDF with Wi-Fi, Bluetooth, TLS, lwIP, storage and libc
about 1.03 MB, which no step here touches.

The size work was a fight with Nim's code generation: eleven stdlib and
package modules patched for the embedded build (`frameos/src/embedded/
patched_*`, because Nim writes a seq and a table per element type), passes
over the generated C (`drop_nim_dead_checks.py`, `fold_nim_inlines.py`,
`fold_nim_strings.py`, `fold_identical_code.py`), a hot-module list by file
name. The checks a Defect needs were 108,624 B (`-d:danger`, 2026-12-02) and
their propagation 148 KB before #1397 took 48 KB of it.

The C shell (`embedded/esp32/main`) is 56.6k lines; about 24k of them do
jobs the Pi does again in about 23k lines of Nim (the cloud client, the HTTP
API, settings, the Wi-Fi portal, the frame page's facts, the store and code
hosts, LAN access, the schedule, OTA, the render loop). The boundary between
the two was 49 Nim exports wrapped as 82 `frameos_nim_*` functions, JSON
text through 23 of the 48 entry points, one mutex around every call and
eleven `setjmp` guards (2026-12-03). On the Pi, Nim refs that crossed a
thread or a `.so` boundary crashed frames four times (`driver_abi.nim` in
v2026.8.17–.23, the auth cache 2026-09-06, `getLastPublicState` 2026-09-19,
`ExportedScene` 2026-11-24).

**The end state.** C for everything native, the same C on every host: the
engine and the device agent (plane link, HTTP API, settings, scene store,
OTA) written once against a small platform layer (ESP-IDF, POSIX, wasm).
QuickJS, ESP-IDF and every panel vendor are C already, so the boundary goes
away instead of getting thinner. Allocation failure is a return value
(decision 6). A host test compiles in about a second, where a Nim test
binary is about 6 s of compile. The image codecs sit behind one interface (a
byte source in, rows into a target out), so a platform can bring a faster
decoder of its own; the decode stays on the device and streaming.

**What C gives up.** A Defect (an index out of range, a nil ref, an
overflow) is caught at the C API's entry points today and fails a node or a
window. C has no Defect: a fault in native code is a reboot or a silent
overwrite. What stands in for it: app code in JavaScript (an exception or a
spent budget stops one scene), every reader of bytes the frame did not make
written over one checked cursor and fuzzed under AddressSanitizer as pixie's
decoders are (`make fuzz-pixie`), a scene's memory as a region (decision 6),
and the boot guard for what is left. That is less than Nim gives: a wrong
index in the layout or the rasterizer is a crash where today it is a failed
node.

**Why not Rust.** It would have made the thread crashes compile errors, but
it brings the generic monomorphization the seq and table patches fight,
`core::fmt`'s weight, and on the S3's Xtensa a toolchain from Espressif's
fork. With one thread owning the engine (decision 7) and the policy in JS
(decision 2), the native code is small enough for C with the ASan host tests
this repo already runs.

**Decided** (0.1): gradually, by replacement, and only where a port gains
space or speed. The ports so far are in step 5.5.

## 2. Native code is mechanism; policy and all UI are JS bytecode

**Done for the system UI** (steps 3.2 to 3.5, docs/system-apps.md). The
switcher, the scene settings with the frame page and the status screen are
JSX apps in a QuickJS runtime of their own, whose heap no scene can take (an
arena of 256 KB of PSRAM reserved at boot on an ESP32), shipped as deflated
bytecode (39,676 B for the three). The status screen's fallback is the
firmware's lines of 5x7 text. One UI language: `ui/theme.nim`'s Nim half and
the Nim `grouped` went with them.

- **How big UI bytecode is** (measured 2026-12-04 with the firmware's
  QuickJS, debug stripped): about 0.85 B of bytecode for a byte of an app's
  source without comments and indentation, where the Nim it replaced was
  about 1.0 B of flash a byte. The small program apps' five times did not
  carry over to UI. Deflated, it halves: the settings' 42.0 KB is 21.3 KB,
  the status screen's 10.7 KB is 5.7.
- **Not taken: bytecode run where it lies.** QuickJS can keep a function's
  bytecode in the buffer it was read from (`JS_READ_OBJ_ROM_DATA`, when its
  atoms land on the numbers they were written with). The image holds the
  bytecode deflated (flash first), so a start inflates it into PSRAM with
  the ROM's tinfl and QuickJS copies what it reads into its heap. Every
  context also copies the preludes.
- **The store and the terminal stay installed scenes**: as bytecode in the
  image they would be 38,990 + 13,395 B more, unless decision 8 ends on a
  resources partition, where bytecode is data like the font.
- **The panel drivers, the same rule**: a controller's sequences are data in
  the driver's own source, its quirks small functions (step 6.1).

## 3. The app is the unit; the graph is an editor feature

**Done** (steps 1.1 and 1.7). A scene is one app (`"app": "<key>"`, its
fields the scene's, read as `app.state`; 108 of the samples,
docs/scene-apps.md) or a graph, and a graph runs as it was sent, on an
interpreter written in JavaScript and shipped as bytecode
(docs/graph-interpreter.md). The scene compiler, its program and natives,
the planner, the node cache and the Nim apps are out of the tree, and no
stored scene was converted. The editor keeps the diagram as a format.

**Left.**

- A field of a graph is declared up to four times (the scene's `fields`, a
  state node, the app's `config.json`, the node's `config`): 1.2, not taken.
- Config values are text in the samples (`"showTitle": "true"`): 1.3.
- A scene cannot share code with another. The desktop helpers (`freeSpot`,
  `refit`, `grouped`, `ownIcon`, `Band`, …) are copied into eight samples and
  held equal by text comparisons in `test_windowed_desktops.nim`: 1.4.
- The device compiles a scene's JavaScript at every start, and a deep
  sleeper at every wake: 1.5.

**The end state.** A scene is an ES module package with a manifest: its
props declared once (type, default, persistence, access, role), its
permissions, its needs, code that imports. Packages are shared and
content-addressed on the frame, so a desktop imports one `freeSpot`. The
device keeps the bytecode it compiled itself, keyed by the source's hash and
the engine's version: no bytecode from a plane, nothing to verify.

## 4. A retained UI tree with React's semantics, reconciled natively

**Today.** Every render runs the app's whole `get()`, and a frame passes
through five representations: the JSX objects, pixie `SvgNode`s
(`js_runtime/jsx.nim`), a `UiNode` tree that is laid out (`ui/layout.nim`),
SVG nodes again with numbers and colours written as attribute strings, and
pixie's element list, diffed for damage (`utils/svg_frames.nim`) and
rasterized. A reconciler grew in piece by piece (`memo()` in C, `signal()`
splices, `UiMemo`, kept parses, keyed-style damage matching), each stage
with a cache of its own to know last time's work again. Around it:

- about eight change detectors (SVG damage and scroll moves, `PixelFrame`
  cells, rhythm copies, the 1-bit run compare, the glass copy and ghost
  tiles, IT8951 tile hashes, the Pi's row shadow, FOSB v2 blocks), and more
  than 25 rules of the form "a new writer into X calls Y" in AGENTS.md;
- a 4x4 keypad press making 55 layout calls; the DVD logo's paths
  rasterized again every frame (about 20 ms); any scene with more than one
  render node off the damage repaint;
- state in five places: scene state, `remember` / `recall`, module
  variables, signals, and the kept state of a server-rendered board (hooks
  are a sixth, behind the switch);
- a tap's render on the SenseCAP home panel: 76 ms on 2026-11-07 (`get()`
  11, the walk 3.5, layout 8, emit 3, parse 4.5, damage 4.6, raster 24.6,
  the interpreter around it about 7), 72.5 ms on 2026-12-04 ("Baselines");
  emit, parse and the damage diff are there only because SVG is the language
  between the stages;
- nothing moves without `get()`: an animation is JavaScript every frame
  (5–11 ms of a frame on the S3), and the one motion the runtime runs itself
  is a flicked box's glide (`ui/glide.nim`);
- a render cannot be dropped: one under way when a finger lands runs to its
  end, because `get()` has moved the app's state on, the canvas is half
  drawn and the damage records describe a frame that is not there.

**Begun**: the tree with hooks, effects and context in C, behind a per-app
switch (4.2 and 4.3, #1283 and #1413), relayout boundaries and motion from
classes for every UI (#1413), and the classes read in C (4.1, #1324). Step 4
has the numbers.

**The end state.** JSX creates native nodes. Tailwind stays the one way to
style, but a class string is parsed once, when a node is made, into a
packed style struct. State is a component's own (hooks, or signals under
them), so a change re-runs that component and not the app. Layout keeps
dirty flags and relayout boundaries. Damage has one source: the bounds of
the nodes that changed. A compositor keeps a layer for what moves (a window,
a bouncing logo, a `<Scene>` hole that falls back to a raster picture
today), and a move is a blit. SVG becomes a content type parsed into the
same display list, not the format between layout and rasterizer, so "one
rasterizer, one damage model, one background rule" still holds. The display
list is mostly rectangles, text and images, which get direct paths in the
rasterizer; general path filling stays for SVG content.

Motion is the compositor's: a transition or an animation declared on a node
(Tailwind's `transition-*`, `duration-*` and `animate-*`, none of which
`ui/fos_style.c` reads today) runs natively on a layer's place and opacity
at the panel's rate, with no `get()` per frame. A flick's glide is the first
of them, not a case of its own.

A render is a transaction. Components run and the tree is reconciled, the
display list is built in the frame's arena (decision 6), and nothing on the
panel or in the damage records changes until it is committed, so a tap can
drop a render under way. React's rule makes that possible: a render has no
side effects, and state moves in handlers and effects (today `get()`
advances a slideshow as it draws it). The models that write the apps write
React and Tailwind fluently, and components, hooks and keys are less to
teach in `docs/scene-guide.md` than `get(app, context)` with
`frameos.remember`.

## 5. A typed, batched bridge with no JSON inside the device

**Done** (step 2): `app.config`, `app.state` and `app.frame` are plain
frozen objects made when first read and again only when what they show moved
(2.1; a property read, where it was a native call and a `jsonToJS`, ~0.3 ms
on the S3); the natives read options straight off the JS objects (2.2);
input rides the event lanes as values on every host and crosses the ESP32's
boundary as `fos_input_t` (2.4, 2.5); one table, `docs/frameos-api.json`,
describes every call and generates the declarations and the scene guide's
table (2.6).

**Left.**

- The bridge is a hand-written native per call with its own reading of its
  arguments: `app_runtime.nim` is 169,031 B, about sixty natives of 1 to
  5 KB each, the largest object the Nim compiler writes into the image. A
  call from JS into the runtime is about 0.12 ms on the S3 (instruction-cache
  misses).
- A JS listener gets its payload as a `JsonNode` turned into a JSValue, and
  every non-input event's payload is a `JsonNode`; the C shell makes about
  1,255 cJSON calls; three JSON implementations are linked (cJSON, `std/json`
  with `parsejson`, QuickJS's own).
- Images, streams and videos are tagged ids into `runtime.images`, not class
  objects (2.3, not taken).

**The end state.** One description of the API generates the declarations,
the guide's table and the bindings: constant tables in flash
(`JSCFunctionListEntry`) with each function's argument kinds, read by one
decoder. State stays the host's (it outlives an interpreter, and other tasks
read it), as a flat typed table and not a tree of `JsonNode` refs. Native
resources are QuickJS class objects holding a pointer. Changes to the tree
cross once per frame as a batch. Events are structs with interned names.
JSON is the network's format, read and written at its edge by one reader.

## 6. Memory as budgets, before the first allocation

**Today** (`docs/esp32-memory.md`, `frameos_nim_glue.c`). Nim's allocator
cannot refuse: a failure spends a 1 MB reserve, then longjmps out of the
guarded call, skipping every destructor and `finally`, and the frame
restarts once leaks pass half its baseline. On an 8 MB board a scene is a
realm in a shared runtime, so one scene's out-of-memory abort resets every
scene. The system apps have an arena of their own (decision 2). A frame made
about 560 allocations and frees on the PSRAM heap, about 5 ms of it
(2026-10-25, not measured since). The largest free block is no longer a walk
of the heap (`fos_heap_largest_free_block`, #1380).

**The end state.** Each scene's runtime allocates from its own region, and
closing the scene drops the region whole: nothing to leak. A scene's native
resources (decoded images, streams, layers) are on the scene's own list, so
a region dropped without running JavaScript's finalizers still frees them.
What lives for one frame (layout scratch, the display list, text runs) comes
from a frame arena taken once and reset at each commit: no heap calls per
frame, nothing to fragment, and resetting it is how a render is dropped
(decision 4). Render buffers come from pools sized at boot from the panel.
Native code sees allocation failure as a value and says so. A scene that
runs out of memory stops alone, on every board. Contiguity is handled by
taking the big blocks first, as the canvas is taken before Wi-Fi today.

## 7. One engine shape on every host; the Pi's system work in its own process

**Today.** Two Nim hosts keep the same rules: `runner.nim` (many scenes, on
a thread of its own) and `single_scene_host.nim` (the ESP32 and wasm), with
about 200 `when defined(frameosEmbedded)` branches. On a Pi the engine
shares a process and threads with the HTTP server (92 routes), the Wi-Fi
portal and supplicant control, upgrades, mounts, video and the cloud client:
the setting in which refs crossed threads. The settings are one table on
both (5.3).

**The end state.** The engine is single-threaded on every host, as the
ESP32's render task is, and its workers exchange plain messages. On Linux,
network, upgrade and mount management are a separate agent process, or the
OS's (NetworkManager, systemd, an A/B updater), so the engine is the same
program as on the ESP32.

## 8. The flash layout: not decided

**Today.** The 8 MB layout has two 3520 KB slots (`embedded/esp32/
partitions.csv`: 64 KB of tables, the two slots, 1 MB of `/state`). At
v2026.12.6 the image fills 89.95 % of a slot, 1,872 B under the owner's 90 %
line, with 362,320 B free. The 16 and 32 MB layouts' 4032 KB slots are at
about 79 %. The 4 MB layout is one `factory` slot and no update over the air.
A new image marks itself valid after it boots, and the bootloader goes back
to the slot before when it does not (`CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`).

**Ruled out (owner).** A compressed binary; rodata inflated into PSRAM
(#1208); features cut to reach the line. Whatever the layout, code is
uncompressed and executed in place.

**Open.** Three layouts keep to that:

| | Two full slots (today) | One app slot and a recovery image | Two slots and a resources partition |
|---|---|---|---|
| What it is | as it is | the update is written straight into the app slot by a small image that only joins Wi-Fi, fetches, checks the signature and writes; both executed in place | what is data and the same in both slots is stored once and mapped where it lies (`esp_partition_mmap`: no RAM, nothing inflated) |
| Room on 8 MB | none: 3520 KB a slot | about 6 MB for the app beside a 1 MB recovery image and today's `/state` | about 215 KB out of each slot (the font 61,135 B, QuickJS's Unicode tables 49,920, the CA bundle 19,458, the bytecode about 84 KB), then drivers as data |
| Rollback | to the image before, with no network | none: an image that will not start is fetched again, which needs the network | as today for the code; the image must start with the resources from before its update and from after |
| An update | never without a working image | no scene for the length of a download | two writes, in an order that always leaves a pair that works |
| What is new | nothing | a second signed image with updates of its own; the C3 thin client's whole image (1,398,160 B) is an upper bound for it | a second signed artifact and its version; addresses not known at link time (QuickJS's tables through a pointer: a change in quickts); its room taken from `/state` |
| Boards in the field | all | none over the air: a partition table changes at a USB flash only | none over the air as a partition; as files on `/state` read a page at a time (as the card's fonts are) the font alone could move on every board, with a native fallback face for a wiped `/state` |

What would settle it: what the source still gives back (measured so far:
the graph's runtime −143 KB, the system UI −58 KB, Nim's output written
smaller −72 KB, four C ports −24 KB), what a feature costs from here
(Bluetooth was 185 KB in one change), whether rollback has saved frames (the
firmware does not report that it went back to its slot before), and how
many boards a new layout cannot reach (every 8 MB board flashed so far keeps
its table until a USB flash). No step waits for it.

## 9. A rule shared with the planes is implemented once

**Today.** About twenty fixture corpora (`docs/*-fixtures.json`) and a dozen
generators (`frameos/tools/generate_*.py`) keep rules equal across Nim, C,
TypeScript, Python, Swift and Kotlin. The canvas-format rule alone has five
or six copies (`frameos_display.h`). Data generated from one table is cheap
and right; logic ported five times and pinned by a corpus is the expensive
part.

**The end state.** A rule that is logic (render scale, the canvas format, an
event map's resolution, a scene icon's check, upgrade stops) is a function of
the engine, and its wasm build, which both planes already run for previews
and thin clients, exports it to them. Generated tables stay for data. A
corpus becomes the tests of one implementation instead of the contract
between five. A reader that cannot run wasm (the phone apps) keeps a
generated or ported copy.

## 10. A flash store made for scenes, not a file system adapted to them

**Today.** `/state` is SPIFFS, and the scene store is a set of rules for
living with it (AGENTS.md, "One scene at a time on the ESP32"): a lookup by
name is about 0.5 s on the 32 MB boards' 24 MB `/state`, so the store lists
the directory once and never stats per change; finding what to erase must
not walk the partition per block (`fos_spiffs_gc.c`); a flash write stalls
both cores, so writes are paced around renders and taps by a task of their
own. A filesystem bench of 2026-11-29, not in the tree (`fsbench`: one
board, medians of ten wakes from deep sleep), puts numbers on the read side:

| A wake | SPIFFS | LittleFS | LittleFS, its used size cached |
|---|---:|---:|---:|
| Mount | 1,092 ms | 21 ms | 21 ms |
| Flash time before the picture | 2,568 ms | 600 ms | 182 ms |
| The picture on the panel | 5.03 s | 2.96 s | 2.51 s |
| Asleep again | 7.72 s | 5.68 s | 5.21 s |

A second of every wake is the mount, on a board whose battery is counted in
wakes.

**The end state.** The store's interface is the one `fos_scene_store.c` has
(one scene put, replaced or removed, a set staged and committed, the index
switched), over storage chosen for it: a file system whose mount and lookups
do not grow with the partition (LittleFS, by the bench), or a log of records
with no names at all. Either reformats `/state`, which for boards in the
field is a migration behind a required upgrade stop.

**Where it is.** The firmware has both: a blank state partition is made
LittleFS, one with SPIFFS stays as it is
(`embedded/esp32/README.md`, "The state partition's file system"). Next: the
migration, after which SPIFFS and its rules (`fos_spiffs_gc.c`) go.

## What we keep exactly as it is

- **QuickJS, with TypeScript and JSX parsed in its parser** (quickts:
  +13.2 KB on xtensa against a transpiler's 80–90 KB). Engines of the V8 or
  Hermes kind do not fit, and smaller ones do not run real TypeScript apps.
- **One engine everywhere**: the device, the browser preview, the planes'
  renders for thin clients and virtual frames, `tools/ux-bench`.
- **The panel buffer as the canvas** in the panel's format, dithered at the
  store.
- **E-paper partial refresh** with the glass's wear counted per tile, the
  IT8951's tile hashes, DU while someone taps and GC16 once they stop.
- **A press shown before the render** (`lcd_press.c`, the LED and the DU box
  on e-paper) and the loading mark.
- **The render task owns scene work**; everything else queues for it.
- **The events contract** and its generated tables; input through one
  module (`input_state.nim`).
- **`fast` / `paper` / `color` as what a panel can do**, never its material.
- **Streaming decode on the device**, no image proxies, fonts read where
  they lie.
- **One signed image** for every board, the panel a setting.
- **Code uncompressed and executed in place.**
- **One scene written at a time**, to a new slot, with the index switched.
- **The measuring habit**: the size comment on every PR, the hardware bench,
  the UX bench.

## What we would still not do

- **LVGL or ThorVG.** Measured at +112 KB and about 170 KB, and neither is a
  React-shaped retained tree.
- **Bytecode from a plane.** `JS_ReadObject` trusts what it reads; the
  device compiles its own.
- **An image per board.** The panel stays a setting.
- **A compressed image, or code or rodata inflated into RAM** (decision 8).

# Part 2: the way there

## Rules for the whole way

- **Every step ships alone and keeps every behaviour**; main is releasable
  between any two. Nothing is a long-lived branch.
- **Every step reports its numbers**: the ESP32 image (the firmware-size
  comment), and for anything that touches rendering the bench numbers in
  "Baselines" and `tools/ux-bench`'s contact sheets.
- **A port to C is made for a measured gain** in space or speed (0.1). A new
  native subsystem without untrusted input is written in C and called
  through the boundary that exists.
- **Nothing the end state removes gets a new user** (the freeze, 0.2): no new
  UI in Nim, no new JSON text across the C↔Nim boundary or into a new native,
  no new copy of a rule in a second language, no new per-key settings code,
  no new helper copied between samples.

## Step 0: decisions and baselines (done)

- [x] **0.1 The decisions** (owner): "The owner's decisions" above. Still
  open: "A UI is an SVG" (4.4) and the table at the end, each as its step
  comes.
- [x] **0.2 The freeze**, in AGENTS.md "Where the runtime is going"
  (2026-12-04).
- [x] **0.3 Baselines**, at the end of this page (main 835feeb2b, 2026.12.0,
  2026-12-04).
- [x] **0.4 Compiled scenes deleted** (2026.12.0, #1239): every scene runs
  in the interpreter, `docs/nim-to-js-conversion.md` is the way across. It
  saved no flash on the ESP32, which never held them.

## Step 1: the app as the unit (decision 3)

- [x] **1.1 A scene that is one app** (2026-12-15). A scene written
  `"app": "<key>"` with no nodes is that app: `get()` is the picture,
  `onEvent` hears the events, its fields are the scene's, and it enters no
  graph (`interpreter.runSceneApp`). The runtime (#1268), the editor
  (#1269), both planes (#1272), the scene AIs, frames with no plane and the
  store's zips (#1274), the browser previews (#1277), and the 108 samples
  that were one app already (#1316). Finding the shape in a graph was not
  taken (#1264). On the SenseCAP the program around an app node was 2.8 ms
  of a key and 90 ms of a scene's start; the rest of the "~7 ms not located"
  is the render around every scene.
- [ ] **1.2 Fields declared once.** An app's fields default to the scene's
  fields of the same name, and the state nodes and edges that only forward a
  field go ("Analog clock face": 15 state nodes, 18 edges).
  - **Not taken (2026-12-07, #1241 closed).** Built as a name match: a JS
    app's field its node neither sets nor wires read the scene's field of
    that name, live (about 1 KB of the image). It changes what a scene
    already on a frame does (an app field left at its default starts reading
    an unrelated scene field of the same name), and it is one rule in three
    languages. Open: a binding the editor writes explicitly, or one the
    planes lower to edges, so that the device keeps reading edges.
- [ ] **1.3 Typed config values.** Numbers and booleans as JSON numbers and
  booleans in scenes.json.
  - **In part (#1266, 2026-12-07):** the editor saves and compares values
    typed (`sceneValues.ts`, `docs/scene-value-fixtures.json`) and the cloud's
    scene lint asks the AI for the typed form. Every supported runtime reads
    both forms, so nothing is lowered and the image did not change. The
    samples keep their values as text.
- [ ] **1.4 Shared packages.** A scene app can `import` from
  `@frameos/<package>`, resolved by the module loader from packages on the
  frame, content-addressed (a scene lists what it needs by name and hash); a
  plane sends a package once per frame, as it sends assets. On an ESP32 they
  live on `/state` beside the scene slots and count in `hardware.storage`.
  The first package is the desktops' helpers.
  - **Sized (2026-12-04):** the thirteen functions the copy checks pin are
    15.3 KB of source once and 82.0 KB across the eight desktops. A frame
    holding one desktop gains nothing; one holding several gains about 15 KB
    of source and its bytecode per extra desktop. The work is the scene
    store's, both planes' pushes, the editor and the store.
- [ ] **1.5 A bytecode cache on the device**: the bytecode the device
  compiled for a scene's apps and packages kept on storage, keyed by the
  source's hash and the QuickJS and quickts versions, and read at the next
  start; on an ESP32 a cache, never part of the scene's set.
  - **Measured on a host (2026-12-04):** the samples' 246 JS modules compile
    in 167 ms and read from their bytecode in 9.4 ms (18x); the bytecode is
    83 % of the source. On an ESP32 the cache is a file read, and a SPIFFS
    lookup by name is about 0.5 s on the 32 MB boards' `/state`, more than a
    small scene's compile: the win needs the S3's own compile time and a
    store that finds the file without a lookup (6.2).
- [x] **1.6 The program from the plane**: settled by 1.7. No program is
  made anywhere, the device's compiler is out of the tree, and nothing is
  lowered.
- [x] **1.7 The graph's runtime off the device** (2026-12-16, #1373), another
  way than planned: the graph stays, on the frame and in scenes.json, and an
  interpreter written in JavaScript, shipped as deflated bytecode, runs it
  over the calls any app has (docs/graph-interpreter.md). The compiler, the
  planner, the node cache and the Nim apps are out of the tree: −99,488 B,
  and −143,392 with what followed (docs/esp32-image-size.md, from "The
  graph's old runtime"). The lowering planned here was built too (#1308, a
  graph written as an app: −112 KB, a converter on both planes and every
  frame, scenes that came back as code) and not taken.

## Step 2: the bridge (decision 5)

- [x] **2.1 `app.config`, `app.state`, `app.frame` as plain objects**
  (#1261, 2026-12-07 to 12-09). Frozen, made when the app first reads them
  and again only when a value they were built from is replaced
  (`syncAppViews`); `context` is one object the prelude changes in place;
  objects and arrays are converted when read. The Proxy and its natives are
  gone. On the SenseCAP a Calculator key's `get()` is about 1 ms faster and a
  scene's start even; the image +1,536 B. AGENTS.md "What a JS app reads"
  has the rules this left.
- [x] **2.2 Options read off the JS object** (#1261): `jsPlainToJson` reads
  a plain object as `JSON.stringify` would. Text stays where the far side is
  text: `storeAction`, the frame / code / transfer ops, `remember`, an HTTP
  body.
- [ ] **2.3 Images, streams and videos as QuickJS class objects** with a
  finalizer.
  - **Not taken (2026-12-07):** the ids are how a render's images are capped
    (`MaxKeptImages`, the thumbnails' 48) and let go at the end of a call; a
    finalizer frees an image when QuickJS collects it, which on an ESP32 is
    later than the render that made it. It goes with 3.6's per-scene list of
    what a scene holds.
- [ ] **2.4 Events typed inside the device.**
  - **Done in part (#1275, 2026-12-07)**, `docs/events.md` "Input as values
    on every host": every envelope carries its contract id (`EventId`, the
    firmware's `fos_event_id_t` the same numbers), and input rides the lane
    as values (`InputEvent`), its JSON made at delivery only when a listener
    exists.
  - **Left:** a JS listener still gets its payload as a `JsonNode` turned
    into a JSValue, and a non-input contract event's payload is a `JsonNode`.
- [ ] **2.5 The C↔Nim entry points without JSON.**
  - **Done in part (#1275):** the ESP32's touch, keys and Bluetooth hand the
    dispatcher a `fos_input_t`; JSON is written only where an event leaves
    the render task (`fos_input.c`). The status screen's facts are a
    `fos_status_info_t`. Image +4,752 B.
  - **Left, on purpose:** the accelerometer stays JSON (its task is not the
    render task, so its events are queued as text anyway); the palette,
    colours, keyboard layout and event map are JSON documents read once when
    they change, stored as text.
- [x] **2.6 One description of the `frameos` API** (#1258, 2026-12-07):
  `docs/frameos-api.json`, every call's overloads with their arguments and
  result by kind and by TypeScript type, its permission and its hosts;
  `generate_frameos_api.py` writes the declarations, and
  `test_frameos_api_table.nim` holds the runtime's own objects to it. What
  5.5 would add: binding tables generated from the kinds.

## Step 3: the system runtime and memory (decisions 2 and 6)

- [ ] **3.1 Measure, then decide** (owner: "PSRAM is precious"): a QuickJS
  runtime per scene with a hard budget on an 8 MB board (about 155 KB each,
  two windows there) against today's realms (about 40 KB each).
  - **The system runtime's half is answered (2026-12-17):** an arena of
    256 KB of PSRAM reserved at boot, a floor and not a ceiling: what does
    not fit spills into PSRAM while there is room and is given back when the
    app goes (the settings fill it; the switcher over 256 scenes spills
    141 KB). docs/system-apps.md "Where it runs", "What it costs".
  - **Left:** a runtime per scene, not measured.
- [x] **3.2 The system runtime** (#1240, 2026-12-17): its context is made
  with the first system app and kept for the life of the process, in the
  arena; a scene that used up its heap leaves it working. Not read in place
  (decision 2).
- [x] **3.3 The scene switcher as a JSX app** (#1240): −3,120 B.
- [x] **3.4 The scene settings and the frame page** (#1386): −40,144 B. The
  frame page's hooks stay what the Terminal's `frameos.frame` reads too;
  what only the page asks is `frameos/frame_page.nim`, operations a system
  app alone is given. `ui/theme.nim` stays: its `role` dresses any app's
  `look=` element.
- [x] **3.5 The status screen** (#1386): −15,056 B; an ESP32's status screen
  and its setup hotspot's are one app, and a status screen that did not draw
  fails its render so the firmware's 5x7 lines show.
- [ ] **3.6 Per-scene heaps**, if 3.1 says so: a scene's runtime allocates
  from its own region (one block taken from PSRAM at the scene's start, an
  allocator behind `JS_NewRuntime2`, its size the scene's budget), closing
  it frees the region, and running out stops that scene alone while the
  system runtime says why. Two things settled in the same change: a region
  dropped whole runs no finalizers, so the scene's native resources are on
  a list of the scene's and freed from it; and a region cannot grow, so a
  desktop's windows are sized when they open (`windowLimit` counts them by
  the PSRAM the panel leaves).
- [ ] **3.7 Native allocations that can fail**: render buffers and layout
  pools sized at a scene's start from the panel; `makeRoomForBlock`'s rule
  for every allocation the size of an input; the emergency reserve shrinks
  as paths stop needing it.
- [ ] **3.8 A frame arena**: what lives for one frame (layout scratch, the
  display list of 4.4, text runs) comes from one block taken once and reset
  at each commit. Measure the heap calls a frame and the largest free block
  after a soak: per-frame code then neither allocates nor fragments.
  - **Measured (2026-12-20), with 4.4:** the heap calls of a frame on a host
    (malloc wrapped at link time, `-d:useMalloc`; a 480x480 home panel of nine
    cards, one lit at each tap, and a list of 60 rows scrolled, the layout and
    the repaint into three RGB565 buffers with kept frames): a tap 374 → 367,
    a scroll 1,240 → 411. What a frame keeps as scratch stays allocated between
    frames (the placements of a list, the compare's marks and keys, one paint
    for every solid fill, a list's room made as large as the last one's); the
    items that did not change are the objects they were. A square box keeping
    its outline made a tap 313, and was taken out: a path a box for as long as
    the box lives, which a chart of a box a column pays in memory. No arena:
    the items outlive a frame by design (a kept frame is a list of them), and
    what is left is the layout's nodes and the texts set again. The largest
    free block on a board, after the full bench of #1470 (every scene,
    desktops, input and a soak of three rounds of every scene, about 70
    minutes): the SenseCAP Indicator 1,950 KB of 3,016 free (65 %), the
    Advance 7.0" 1,149 of 1,634 (70 %), the AMOLED 1.75 2,815 of 4,264 (66 %),
    the E1002 3,711 of 4,793 (77 %), the E1003 3,071 of 3,775 (81 %), and the
    free PSRAM level from the soak's second round on, on every board. What
    frames allocate does not break the heap up so far that a render's one big
    block (a layer's ring, a photo) misses it: no arena (2026-12-21).

## Step 4: the retained tree (decision 4)

The largest step. Each item is new code behind the existing JSX entry,
switched on per scene until it carries every sample, then the old path goes.

- [x] **4.1 Typed style.** A class string is interned and parsed once into a
  packed style struct; the layout reads structs; what it emits carries
  numbers, not attribute strings (`docs/ui-todo.md` item 6).
  - **Done as far as it pays (2026-12-20).** The layout emits items with
    numbers (4.4). A class string's read is kept by its content
    (`readClasses`, 128 slots): a fresh layout of a list of 120 rows read
    classes 363 times, 361 of them from the cache, 42 µs of 2,144 (2 %) on a
    host. A program of the parsed classes, applied to what a node inherits,
    would save part of that 2 %: not built.
  - **Begun (#1324, 2026-12-16):** the struct is there and read in C
    (`ui/fos_style.c` into `fos_box_t` / `fos_text_t`, the layout's `Box` and
    `Text`; a class that sets one field is a row of a table). A class string
    is still read each time the layout makes its node (`readClasses`), and
    what the layout emits still carries attribute strings.
- [x] **4.2 Component state.** Hooks with React's rules (`useState`,
  `useReducer`, `useMemo`, keys), kept per component instance, so a change
  re-runs that component alone. UI state stops living in `remember` /
  `recall` and in module variables; the scene guide says so and the AI evals
  run (AGENTS.md, "AI scene chat").
  - **2026-12-19, #1413:** `useEffect` (with `useLayoutEffect`, the same
    hook) and `createContext` / `useContext` beside the hooks of #1283, in C,
    for an app that says `"jsx": "tree"`. Effects run once the tree is read
    and before it is drawn, so what they set is drawn by the same render: no
    second refresh of a slow panel. The hooks stayed out of the declarations
    and the scene guide while the tree was a switch (4.7). With them published
    and the tree every UI's, the AI evals against main the same day
    (gpt-6.1-terra, 28 cases) were 28/28 and judge 4.90 against 27/28 and
    4.76.
  - **Published (2026-12-19, stacked on the tree for every app):**
    `docs/frameos-api.json`, `appTypeDeclarations.ts` and the scene guide
    (and its backend and cloud copies) have the hooks, `useEffect` and
    context, in the text those evals ran on.
- [x] **4.3 The retained node tree**: components' output reconciled into it
  by key and position, with dirty flags and relayout boundaries, so a keypad
  press lays out the key, not 55 nodes.
  - **Relayout boundaries (2026-12-19, #1413), every UI's:** a box built
    again only because something in it changed takes over every answer its
    old node worked out in the pass that placed its children, once each
    changed child lays out as the old one did (`ui/layout.nim`
    `takesLastAnswers`). The Calculator's keypad
    press: 17 layout calls where it made 55; on a host the layout part of a
    press 6.5 → 3.0 µs, a cell of a 10 × 10 grid 4.0 → 2.1. It costs no
    memory the layout did not take: a node keeps five answers, each 20 bytes
    with the pass that asked it in the bits beside its fixed sides, in the
    room four took (a node of a UI is 992 bytes, 960 before; a first version
    that kept its asks apart was 1,240, and Sudoku's peak 60 KB over). On a
    board (2026-12-21, the SenseCAP Indicator, its Calculator's keys tapped
    from the console, an image of this branch built with the boundaries and
    one without, in turn): the layout of a key's tap 3.3 to 3.4 ms median
    against 3.9, the render 20 to 21 ms against 21. Kept answers had taken
    most of it already: what is left of a tap there is the raster.
  - **Refs to nodes (2026-12-20).** `ref={r}` on an element (useRef's object,
    or a function) is numbered with its handlers (jsx.nim `refAttr`, C's
    `frameos_tree_props`), and a tree that has one runs its effects after
    the layout (`treeAfterLayout`): the layout gives each such element its
    box, `r.current` is `{x, y, width, height}` in the UI's pixels (a
    function ref is called with it), then the effects run, and what they set
    is laid out again before anything is drawn, as React renders again
    before the paint after a layout effect. A tree with no ref runs its
    effects before the layout, as it did. `test_jsx_tree.nim` "a ref has its
    element's box". In the scene guide since 2026-12-21, with the rule that a
    handler that calls `frameos.setState` runs `get()`: the AI evals against
    main the same day (gpt-6.3-astra, 36 cases) 34/36 and judge 4.89 against
    35/36 and 4.79, the pairwise judge 8 wins to 7 and 14 ties (the one case
    lost asked about a word game's likeness and built nothing).
- **Begun 2026-12-08 (#1283, in 2026.12.3): 4.2 and the first half of
  4.3**, behind an app's `"jsx": "tree"` (docs/jsx-ui.md "The retained
  tree"). The tree is in C (`js_runtime/jsx_native.nim`: fibers matched by
  key, else place and type; `get()` its root component), with `useState`,
  `useReducer`, `useMemo`, `useCallback`, `useRef` and signals subscribing
  any component, and only the nodes of what changed read again (`jsx.nim`
  `treeSync` then, `treeRead` since the merge below). Hook state lives with the interpreter: `app.state` and
  `frameos.remember` keep what must outlive one. +10,176 B; about 4.9 KB of
  the classic `memo()` slots and splices go when the tree carries every
  sample. Not there: refs to nodes.

  SenseCAP, one tap's render in ms (debug 0; two rounds, n = 16), a 10 × 10
  grid of cells a tap toggles, written four ways:

  | The grid written as | ms | get | walk | layout | emit | parse | raster |
  |---|---|---|---|---|---|---|---|
  | plain components, module state (a whole `get()`) | 115.5 (111–140) | 20.4 | 31.3 | 20.2 | 8.4 | 4.5 | 11.4 |
  | `memo()` and a `signal()` per cell | 50.5 (47–76) | 2.1 | 1.7 | 10.1 | 8.7 | 4.5 | 11.4 |
  | `useState` in each cell, the tree | **50** (48–73) | 2.1 | 1.9 | 9.9 | 8.8 | 4.6 | 11.4 |
  | the plain one, the tree switched on | **83** (79–108) | 35.3 | 1.8 | 9.7 | 7.7 | 4.6 | 11.1 |

  The samples under the Windows 98 desktop, in turn (main, the branch, the
  tree forced on for every app):

  | ms a tap's render (debug 0) | main | branch, tree off | tree on for every app |
  |---|---|---|---|
  | Calculator key | 62, 63.5 | 62, 62 | **56.5, 57.5** |
  | Home card | 72.5, 72 | 74, 74 | 73.5, 74 |
  | DVD Logo Bounce, fps | 29.2, 29.2 | 29.2, 28.6 | 29.2, 28.6 |

  Component state reaches what `memo()` and signals reach, written as React
  is written, and a plain app that changes nothing but the switch gets a
  quarter off. Its `get()` is slower (20.4 → 35.3 ms: about 37 µs to read a
  component into the tree on the S3). Home, `memo()` and signals already,
  gains nothing. With the trees of a desktop and three scenes kept, 22 to
  36 KB less PSRAM was free. What the numbers asked for next: the tree's own
  reading (props compared without listing them: not done), relayout
  boundaries and `useEffect` (done in #1413), and every app on the tree
  (tried in #1413 and taken back, 4.7). The SenseCAP with every app on the
  tree, the release and #1413 as it was then in turn (two rounds, the bench's
  benchmark and builtin suites):

  | ms (debug 0) | 2026.12.6 | every app on the tree |
  |---|---|---|
  | Bench: UI, a render | 177, 174 | **150, 159** |
  | Bench: UI, the scene's first render | 797, 804 | 846, 867 |
  | Bench: CPU, a render | 3020, 3050 | 2962, 2998 |
  | Bench: raster / image, a render | 1820, 1824 / 1453, 1480 | 1823, 1832 / 1481, 1467 |
  | the scene list / settings opened | 1173, 1029 / 771, 755 | 1029, 1029 / 776, 772 |
  | a box scrolled by a flick, a picture | 176, 178 | 178, 187 |
  | a spinner and a pulse (4.6), fps | nothing moves | **29.5, 29.5** (21 ms a frame) |

  A UI's render is a tenth quicker and its first render 6 % slower (reading
  every component into the tree); the rest is level, the free memory too.
  What every app on the tree did to the samples is in 4.7.
- [x] **4.4 A display list between layout and rasterizer**: rectangles,
  rounded rectangles, borders, text runs and images drawn by direct paths;
  `<svg>` content parsed into the same list and filled by pixie's path code.
  Damage is the old and new bounds of the nodes that changed;
  `svg_frames.nim`'s list diff goes, and so does the SVG emitted by
  `ui/layout.nim`. The list is built in the frame arena (3.8) and the panel
  and the damage records change at one commit, so a render under way when a
  finger lands is dropped and started again with the tap in it. It needs
  components that render without side effects: the guide says so, and the
  samples whose `get()` moves state on as it draws (a slideshow's index)
  move it in a handler or an effect. "A UI is an SVG" is revised here.
  - **Where it is (2026-12-19):** the layout hands pixie most of what it
    draws as values already (a glyph's or a box's `path` and `offset`, its
    fill and opacity: pixie's `filled`), so the attribute strings left are a
    square box's `<rect>`, gradients, viewports and pictures. The parse, the
    element list's diff and the per-buffer records of `svg_frames.nim` are
    as they were. Not started.
  - **Weighed (2026-12-20), not built.** In the ESP32-S3 image of this
    branch: pixie's SVG module is 65.5 KB, of which its parser 30.3 KB
    (needed for `<svg>` content whatever happens) and the damage machinery
    this item retires 9.3 KB (`scrollDamage` 3.0, `movedAs` 1.3,
    `damageRects` 1.2, `align` 1.0, the rest); `svg_frames.nim` 16.9 KB, of
    which the scroll layers stay and about 7 KB of records and compares go;
    the layout's emit 18.3 KB, which a display list replaces with an emit of
    its own of about that size. A display list with direct paths for
    rectangles, text runs and pictures adds what pixie's path filler already
    does for them. So the step is near flash-neutral (within 5 KB either
    way), for what emit, parse and damage cost a UI's render on a SenseCAP:
    4 ms of a scroll's frame, 10 to 15 ms of a tap's, 6 of the DVD logo's.
    Its larger gain is a render that can be dropped for a tap, which needs
    the frame arena (3.8) first. At 93.4 % of the slot (main, 2026-12-20)
    and with binary size the first objective, it waits for 3.8 and for a
    design whose list takes more out than it brings (the UI's parse goes, the
    nodes are the list).
  - **Built (2026-12-20)**, the owner having put the image's size aside for
    it: `ui/display_list.nim` (docs/jsx-ui.md "The display list"). The layout
    emits items (a square box, a box's shape at a place, its border ring, a
    run of glyphs, a picture, a gradient, the focus ring, an app's `<svg>` as
    pixie parses it) between groups that clip and move them; nothing is
    written as text and read back, and every number and fill is the one the
    SVG it replaces said, so it draws pixel for pixel what that drew. Damage
    is the items: the same item objects for what did not change (a box taken
    back, a text set as before, a paint that says the same: `Owned`), compared
    by identity in order and where they sit, a text glyph by glyph, an item
    keyed by its element and place paired by content with one a frame from
    further back drew (a card put out again); a box that scrolled moves by its
    group (`scrollMove`, pixie's `scrollDamage` retired). A kept frame is a
    list of item references, not a parse. A render is dropped for a press:
    on an ESP32, a press, a release or a key waiting when a UI's render is
    about to draw into the panel's buffer (`fos_client_press_waiting`), it
    draws nothing, its kept frame goes back, the firmware shows nothing new
    and its next pass answers the press with the tree and layout this one
    made (never two in a row). Host numbers, the same UI and buffers as 3.8's:
    a tap repaints 45,534 pixels against 44,304, a scroll 16,041 against
    21,714; on a board, in the PR.
- [x] **4.5 Layers**: what moves (windows, a `<Scene>` hole that would fall
  back to a raster picture, a transform) keeps its pixels in a layer within
  the panel copy budget (`SceneRhythm.embedImage`'s); a move is a blit. The
  DVD logo is a sprite.
  - **A box that scrolls (2026-12-19, #1446)**, the owner's first want: a
    list that scrolls at 30 fps, the scene list's lows of up to a second
    gone. While a box moves (a finger, a glide) it keeps its content's pixels
    in a ring of rows in the canvas's format (docs/jsx-ui.md "A box that
    scrolls is a layer while it moves"): only the rows that come into sight
    are drawn, once, and a scroll copies the rows in sight. The ring is let go
    before a whole `get()` at rest that anything but the box's own scroll
    asked for (the owner's choice, 2026-12-19, of three: kept through a list
    building the rows it scrolled to, gone before a tap's page), with its app
    and when memory is short: held at rest, it ran the Browser out of a
    SenseCAP's memory on the UX bench (fixed, and the bench, every sample on
    every panel against #1440 in turn, is clean). A pointer's render (hover, press, scroll) in a layout
    that ticks ran the scene's whole `get()` a second after the last one
    (the interval it checked was the layout's): every drag of the scene list
    began with 50 to 90 ms of it, on the release too; no more. On the SenseCAP
    Indicator (the scene list, 26 scenes, a finger through the touch task,
    the release in turn, two rounds, debug 0): dragged into new rows 7.0 to
    7.3 fps became 8.4, a second drag on 6.8 to 7.1 became 9.7 to 9.9, at the
    list's end 25 to 30 became 28 to 31, its worst frame 93 to 115 ms 21 to
    23. The scene list's tiles as `memo()`'d components (a piece built again
    runs only its new tiles): 9.2 fps into new rows, the worst frame of a
    drag 300 ms 255 (one run, not in turn).
    What a frame moving into new rows is now: the rows that come in (16 to
    31 ms), the copy of the 480x427 rows in sight (20 to 37 ms: PSRAM is
    shared with the LCD's refresh, ~27 MB/s), JavaScript and layout about
    10. Not 30 fps yet. What is next for it: the worst frame (about 250 ms)
    is a piece built when the list has just come to rest, a whole `get()` at
    rest, before which the ring goes (the Browser's memory) and the list is
    drawn whole; then rows drawn ahead while the finger rests, and a DMA
    copy. The ESP32-S3 image: about +9.7 KB (the layer 3.4 KB, its wiring
    2 KB, the layout's 1.2 KB, pixie's copy and bounds 0.8 KB), to trim once
    the speed is settled. Placement, which the owner asked measured three
    ways: a scroll is whole pixels anyway, so a scroll's ring needs neither
    quarter-pixel copies nor more; the DVD logo's sprite (fractional moves)
    is still to measure.
  - **The scroll, next (2026-12-20, #1450).** Measured a frame at a time on
    the board (a probe that never ships): a steady frame of the first drag
    was 58 ms, of which the rows in sight copied into the panel 16, three
    fills of the page and the box under the ring's opaque pictures 16 (pixie
    hid a window only by one element, and a ring that wraps is two
    pictures), new rows 7 to 9; the first frame of a session also closed
    the scene under the list (58 ms of collection), the ring taking its
    room. Now: what opaque bands hide together is not drawn, a ring is room
    for what is kept, the press makes the ring and the idle wait draws it,
    a list's changes are read node by node, and the copy is one block, by
    DMA on an ESP32 (400 KB 13.6 ms, the CPU 22.7, the RGB panel's refills
    on time), a window's list included (the ring as wide as the panel, its
    columns around the box scratch). The scene list in the Windows 98
    window: into new rows 12 to 14 fps (the release 7.0 to 7.3), a second
    drag 26 (7.0 to 7.2). Left between it and 30: the finger's move (its
    `onScroll` in JavaScript, about 7 ms: 22 of 30 µs on a host is the call
    into the handler), the frame's emit, parse and damage (about 7 ms), the
    copy itself (11 to 16 ms; asynchronous only if the present waits on it),
    the rows that come in.
  - **A move a frame (2026-12-20).** A probe of the input path on the
    SenseCAP showed every frame of a drag running two moves' handlers before
    it drew: a move's ask for a frame (SCENE_RENDER_BIT) was read only at the
    render task's next wait, which returned at once with the finger's next
    move, and the pass's own look at the input delivered another. A move was
    9 to 10 ms: the scroll's `onScroll` in JavaScript 2.1, its event objects
    0.9, the handler's other bookkeeping 1.4, the layout's routing of the
    pointer to the scene in its window 1.5, the dispatcher around it (the
    input state, the event maps, the queued `render`) 2.5. Now the ask is
    read where the input was delivered and the pass does not look again on
    a fast panel (`fos_client.c` `s_input_served`): one move a frame, +64 B.
    The rings take two fifths of render memory (the scene list's 332 KB ring
    was refused by 4 to 8 KB on a first drag, a third of the 985 KB left with
    the scene under the list kept, and that drag drew the list whole at 120
    to 140 ms a frame). The scene list in its Windows 98 window, `touch
    drag`, two runs each, debug 0: the drags after the first 18 to 25 fps on
    main, 27 to 43 here; the first, into rows never drawn, 7 to 14 on main,
    12 to 15 here. What is left of a first drag (60 ms a frame): the rows that
    come in (15), the copy into the panel and the rest of the raster (19), a
    piece of the list built by a whole `get()` now and then (30 to 46 ms of
    JavaScript and 24 to 40 of parse when it comes), and its first frame,
    which draws the rows in sight when the finger moves at once (60 to 75 ms).
  - **The first frame of a first drag (2026-12-20).** In a desktop the scene
    list is a hole, and that frame was 150 to 200 ms on the SenseCAP (344
    glyphs, 52 masks): the whole hole drawn from its items, because no buffer
    had a record of the hole by then. The first of the desktop's passes after
    the list opened put the hole's pixels in from the buffer before
    (`rhythmMoveHole`) with no record, and every restore after it copied from
    a buffer with none, until none was left. Now a hole that did not move is
    brought across by `restorePanelRegion`: only what the two buffers'
    records say differs, and the record comes along. The first frame is 45 ms
    (damage 3, the rows coming in 15; `test_windowed_desktops.nim` "a window
    not due"). What is left of a first drag's worst frame is its release
    (168 ms): the list's whole `get()` (52 ms) and the rows now in view drawn
    without the layer (88 ms).
  - **Windows (2026-12-20).** A window dragged across a desktop ran, on
    every move, the desktop's whole `get()` (150 to 230 ms on the Advance
    7.0", #1450's finding), every hole's scene again as a repaint (the
    holes moved, so nothing kept was trusted), and the whole chrome around
    the holes. Three changes, each for every desktop: a hole that is not due
    takes its pixels from the canvas the pass before finished on, at the
    place it had there (another of an LCD's buffers, or the same canvas,
    moved rows first from the far end: `rhythmHoleSource`, `movePixelsWithin`);
    the chrome around holes keeps a record per buffer as a whole frame does,
    and repaints its damage and where the holes were (`renderListAround`); and
    the desktops' title-bar drag moves the window on a signal of its own,
    so its `Placed` component alone runs (Windows 98, macOS, BeOS, Classic
    Mac, NeXTSTEP, OS/2 Warp and Omarchy's floating windows, each in its own
    code; sizing by an edge is as it was). On a host, a move of a 300x200 window
    over three kept buffers runs no scene and repaints under a third of the
    800x480 desktop, each buffer the same as a whole render. Not measured on
    a board: the bench's made-up finger on a title bar at the top of the
    desktop never moved a window (#1450). Explained (2026-12-20): the top
    edge's 24 px are not in the way (a press held there is the scene's as
    soon as it moves along the edge: a drag through the input rules, the
    C's, from a title bar at y 14 of the 800x480 Windows 98 desktop moves
    the window on a host), and the Advance 7.0" the bench dragged on had no
    desktop around its scene (its stored Tap counter names no layout). Put
    on there with one, the board ran out of room for the window on the
    release (`scene:embed:noMemory`).
  - **Measured on the Advance 7.0" (2026-12-20)**, the repo's Windows 98
    desktop put on and the board restarted so it is the one loaded (the
    board's own was a copy from before the signal drag), Tap counter in a
    360x300 window, its title bar dragged along the desk for 3 s, four times:
    2.3 fps on 2026.12.6, 3.7 to 3.9 on step 4. A frame of it: the window's
    own component and its layout 55 ms (`get`: its signal, no whole
    `get()`), 117 ms of raster (fills 77, the title bar's gradient 12), 10
    of damage. The press and the release are whole `get()`s (the drag in the
    desktop's state, 150 to 230 ms each).
  - **A window too big for the desk is never a hole** (the same Tap counter
    at its own 480x480 on a 404 px high desk): it is cut at the desk's edge
    and drawn as a picture (232 KB), and with no room for that picture each
    pass asked again and emptied the glyph and coverage caches
    (`roomForImage`). Its drag was 1.7 to 1.8 fps, a third of each frame
    its 27 glyphs drawn anew. Asked again as memory is
    (`roomForImageAsIs`), a 3 s drag of it lets go once where it let go five
    times; its frame rate is the same (2.7 to 3.2 fps, a quarter of each
    frame still glyphs: a cause not found yet).
  - **The DVD logo (2026-12-20), its placement three ways**, on the
    SenseCAP Indicator (the sample in its Windows 98 window, 30 fps asked):
    a quarter pixel (pixie's `snapMoving`, as it was) 28.2 to 29.3 fps, 32
    to 34 ms a frame, its masks 95 KB of the coverage cache; whole pixels
    29 fps, 32 ms, 7 KB; exact (every frame filled afresh) 22.4 to 24.1 fps,
    41 to 44 ms, its fills 12.5 to 13 ms a frame against 2.9 from masks. The
    quarter pixel stays: as fast as whole pixels (every mask a hit either
    way), smoother for something slow, and a switch to whole pixels for fast
    movers changes a path's snap between two fills of one frame, which the
    repaint must not see (a frame repainted differed from a whole render of
    it in `test_svg_frames.nim`). The logo is a sprite in the sense that
    matters: what it draws is kept and blended at its new place, 3 ms of the
    frame. The rest is `get()` (8.7 ms), the reader (3.7), parse (3.4) and
    damage (2.6): 4.4's.
  - **A box that moved (2026-12-21).** What was left of a window's drag was
    its frame drawn where it was and where it is at every move (77 ms of the
    117 of raster on the Advance 7.0"), its component's whole tree read again
    (55 ms of JavaScript) and a press that ran the desktop's `get()`. Now:
    - the layout emits an absolute box that only moved where it was first
      drawn, its items the same objects, in a group that moves them
      (`mover`), and a `translate-*` group is a mover too; a kept frame finds
      it (`groupMove`) and moves its pixels when its first item is an opaque
      square box over all it holds, drawing what it uncovered and what in it
      does not move exactly; a square box or border ring on whole pixels
      moves exactly (pixie's `onWholePixels`), and a picture copied straight;
      a clip around it that stays put moves what showed in both frames;
    - a desktop's chrome around holes takes the newest other buffer's pixels
      where its frame differs from that one's (an LCD's buffer is three
      frames behind), the moved box from there, and draws what changed since
      that frame: one frame's step uncovered, not three, the title bar once;
    - an item's bounds under a moved transform are its bounds moved, not
      measured again (an `<svg>` icon was parsed at each place in turn): the
      compare of a move on a host 100 to 38 µs, of two kept frames 62 to 10;
    - pixie fills a box or ring of lines along the axes on whole pixels
      without the rasterizer, every pixel it covers at full coverage through
      the store the rasterizer uses (`fillWholePixels`, 1,200 random shapes
      held to the rasterizer's pixels in every format): a desktop's bevels were
      57 fills a frame of half a millisecond each on the S3;
    - the seven desktops' `Placed` hold what a window holds in a `memo()`
      (85 to 20 µs of JavaScript a move on a host), the drag under way is a
      signal of theirs (`dragging`: a press runs no `get()`, nor does the
      outline at a side), a move before the press returns false, and a
      partial render holds within the sleep the last `get()` asked for (a
      desktop's to the next minute), not its scene's one-second interval;
    - a pass that keeps a desktop's chrome keeps each buffer's record of it
      (`keepPanelChrome`, `restorePanelChrome`): between two drags every
      buffer had lost its record, and each drag began with three frames of
      chrome drawn whole;
    - a handler that sets the scene's state and a signal runs `get()`: it was
      drawn as the signal's partial render, the state's change not shown.

    The Tap counter in a 360x300 window of the repo's Windows 98 desktop,
    its title bar dragged along the desk for 3 s, four times, main (with
    #1465) then this branch on one board: 3.6 to 3.7 fps (a frame 240 ms:
    `get` 58, emit 10, damage 12, raster 124 of which fills 80) against 7.3
    (109 ms: `get` 14, draw 61). Its own 480x480 window on the 404 px desk,
    cut at the edge and drawn as a picture: 6.2 to 7.0 fps (1.7 to 1.8 on
    2026.12.6, 2.7 to 3.2 after #1461). On a host, a move: 48,000 pixels
    drawn against 15,000, the draw 3.4 ms against 1.1. Not built: a drag the
    runtime follows with no JavaScript a move (`docs/perf-todo.md`), a
    public API for the 14 ms left of it.
  - **The scene list's pieces (2026-12-21).** A finger's scroll into another
    piece of the list set the scroll and the touch's time in the state and
    ran the switcher's whole `get()`; on a round panel every step did, for
    its lens. The pieces are a component (`Pieces`) a signal set by the scroll
    runs alone, the scroll kept out of the state while the finger moves
    (docs/scene-switcher.md). The SenseCAP Indicator, the list opened full
    screen, four drags of 700 ms by the touch task, main then this branch:
    the first drag 14.5 fps against 14.9 to 15.9, the drags after 25.8, 32.3,
    38.1 against 28 to 32, 35 to 41, 36 to 40, their worst frames 169, 108, 84
    ms against 36 to 42, 20 to 173, 23 to 62. What a first drag is still made
    of: the rows that come into sight drawn into the ring (18 ms a frame),
    the ring's copy (19), the compare (8) and a move's input (about 10).
- [x] **4.6 Motion without `get()`.** Transitions and animations declared
  on a node (`transition-*`, `duration-*`, `ease-*`, `animate-*`, a `style`
  transform and opacity) and run by the compositor on a layer at the panel's
  rate; the flick's glide (`ui/glide.nim`) and the scroll move become cases
  of it. On a panel that is not `fast` a transition is its last picture, as
  a glide is its stop. New API: the scene guide, the declarations and the AI
  evals. This is the open "refs with setters and a native
  `frameos.animate`" of `docs/perf-todo.md`, with the classes as its first
  form.
  - **First form (2026-12-19, #1413),** docs/jsx-ui.md "Motion": the classes
    (`translate-*`, `scale-*`, `rotate-*`, `transition-*`, `duration-*`,
    `delay-*`, `ease-*`, `animate-{spin,ping,pulse,bounce}`) are rows of
    `ui/fos_style.c`, and a render that drew motion under way asks for the
    next frame a thirtieth of a second away, laid out from the last tree with
    the clock moved, no `get()` (an ESP32 and the browser preview see a
    frame's interval while it lasts, so an LCD's animation mode paces it). A
    moved box is drawn again where it is: 4.5 would make it a blit. What
    moves of a node is apart from its box (`fos_moves_t`, kept in its
    `Motion`, which only a node with such a class has), so a UI without
    motion keeps what it kept. Not yet: the glide and the scroll move as
    cases of it.
  - **The glide stays on the UI's timer (2026-12-20).** A box let go is paced
    by its UI's timer (`ui/fos_ui_events.c`), one picture after the last was
    laid out, as a motion frame is; under motion's loop it would be laid out
    from the clock instead, the same frames and no fewer, and its state
    would move from the C that keeps a UI's events into the layout. Nothing
    to gain on any panel: not done. The scroll move is the display list's
    (4.4).
  - **`origin-*` (2026-12-20)**: Tailwind's nine, two bytes of
    `fos_moves_t`, the point `wrapMoved` turns and scales a box about. A
    transform of a value of its own is a bracketed class (`rotate-[17deg]`):
    no `style` object, classes being the one way to style (the owner's
    2026-10-25 decision), and a box a drag moves is its component's to place
    on a signal (the desktops' windows, 4.5).
- [x] **4.7 Retire** the UI's path through `SvgNode`s in `jsx.nim`, the
  change detectors the tree replaces, and the "a new writer calls Y" rules
  that go with them. The panel's own detectors stay: the glass copy and the
  ghost tiles, the IT8951 hashes, `PixelFrame`, FOSB v2.
  - **Tried and taken back (2026-12-19, #1413).** Every UI on the tree,
    with `memo()` the tree's props comparison and `signal()` marking the
    tree's components, let the classic walker's `memo()` slots, its splices
    of a partial render and the prelude's `__frameosPartial` go (−7,280 B),
    and every host test passed (204 files). The owner's rule, the same day:
    no scene out there may lose what it did, so an app without the switch
    keeps the classic walker. What the UX bench found with every app on the
    tree (every sample on 22 panels, two runs of each build against two of
    main: the games and clocks differ run to run): Visited world map on the
    E1004 lost its title after a scene switch (the trees kept beside it took
    the room its text needed; with no ceiling it drew it). And by
    construction a component runs after `get()` returns, so a
    scene that collects in its components and reads that in `get()` changes,
    and a parent sees a component's element where it saw what it returned.
    What 4.7 needs first: a tree that costs no memory the classic walk did
    not, then the bench the same on every sample. The owner's choice for it
    (2026-12-19): one kept node per element, the tree's fibers merged into
    the layout's nodes, the display list (4.4) their paint and layers (4.5)
    on them.
  - **An element's props go once read** (#1421): compared next time by a
    hash, its handlers kept apart; props that hold an object stay. With the
    tree on for every app, against the classic walker, a scene's peak on the
    UX bench: Nonogram +63 → +23 KB, Sudoku +49 → +5, the Calculator
    +9 → +1, the Scene store +124 → −20. What is left is a fiber per element
    (64 bytes on a 32-bit board): Checkers' board of 640 elements +40 KB,
    Agenda +43. The merge takes those away with the input `SvgNode`s.
  - **One node per element (2026-12-19, stacked on #1421):** the tree is its
    components alone, and an element is the `SvgNode` it is read into,
    known again by its place and a hash of what its tag and props say (in
    C, as they are read, kept as the node's `mark`), its attributes not
    read again; a component's output is kept with a placeholder where a
    component of its own stands and put together, so a node is the object
    it was unless something under it changed. Handlers are numbered by
    their component. With the tree on for every app, against the classic
    walker, a scene's peak on the UX bench (every sample on 22 panels, two
    and three runs of each, flagged ones run again back to back): median
    +1.5 KB, Checkers, Agenda and the calendars level, Theme roles +22 KB,
    Word guess and the Scene store +31 KB (about 450 bytes a component
    instance: its fiber, its record, its template). The one sample the bench
    drew differently, Visited world map's title on the E1004, was the
    graph's: a node's cached JSX handed on as text lost its components
    (fixed in `graph/core.js` `save`). On a host, a whole `get()` of the
    bench's UI scene (48 cards, no components) reads and lays out in 205 µs
    against the classic walker's 246; a hundred plain components that all
    run again, 181 against 175; the Calculator, 49 against 46 (#1413's
    tree: 40). On the SenseCAP the UI scene's render is 148 to 162 ms
    (classic 170 to 186, #1421's tree 139 to 148) and a Calculator key's
    tap 46.5 ms (44, 39). What is left is the reader's bookkeeping a
    component (a template holder, a handler array, the kids' lists made at
    each run). The ESP32 image: +5,424 B over #1421 (the reader is Nim now,
    the hash C), which 4.7's retirement of the classic walker gives back and
    more.
  - **One reader for every app, the classic walker gone (2026-12-19, stacked
    on #1433).** The owner's rule: keep everything existing code does, even
    where it is slower, and put it all on the new paths, with no more memory
    and no slower. An app without the switch keeps its semantics: its
    components run where they are written, `get()` is its tree's one
    component (`treeRead` `classic`), a `memo()`'d element is taken back by
    its number with its handlers (`takeBack`), and a render in which only
    signals were set reads what their `memo()`'d calls made where the old
    elements stood (`treeSplice`), no `get()`. An `<svg>` an app returns,
    `frameos.draw` and `frameos.measure` are drawings, read once with no tree
    (`jsxDrawing`): through the tree a big chart peaked higher (Weather year
    +42 KB on the round 1.46"). `addNodes`, `jsxNode`, `jsxSplice` and the
    handlers' list on the app's entry are gone; `memo()`, `signal()` and the
    hooks are as apps see them. Against the classic walker (the build of
    #1413), every sample on the UX bench (two runs of each, three of the
    walker): no difference that holds back to back (the candidates were
    games), peaks median +16 B, none of the flagged ones above the walker's
    back to back (Nixie clock +24 B, Weather horizon +3 KB, Reversi −9 KB).
    On a host, a whole `get()` of the bench's UI scene reads and lays out in
    305 µs against 352 to 388, a hundred plain components 177 to 190 against
    201 to 220, the Calculator level. On the SenseCAP a Calculator key's tap
    is 38 ms against the release's 47 (no walk; half the layout). The ESP32
    image: +112 B for the step (the reader's classic support about what the
    walker was), +6,672 B over #1413 in all.
  - **The tree every app's (2026-12-19, stacked on #1438).** The owner's
    call, for one model: every app keeps its tree, a component runs where it
    stands after `get()` returns (React's order), `memo(Component)` is the
    tree's props comparison and `signal()` marks the components that read it.
    The `memo()` slots by turn, the records' elements and parents, the
    partial render's splice (`__frameosPartial`, `treeSplice`), `takeBack`,
    the reader's classic way and `"jsx"` in config.json go. Where no tree
    keeps it (a drawing, an app's own tests) a component runs where it is
    written and `memo()` is the component. Two things the switch had hidden:
    a plain component that names a picture by its ref is marked at every
    whole reading, and one that let its props go ran with none (the Kitchen
    sink's Paint; a mark now goes up to the nearest component that kept its
    props); and a component pays a fiber, a record at its first hook or
    signal read, and its output, so a template's placeholder is one shared
    node and a component with none of its own keeps no second list. The UX
    bench, every sample on 22 panels, two runs against three of the classic
    walker (the build of #1413), the flagged ones run again back to back: no
    sample draws or answers differently; peaks median +8 B, Colors +12.2 KB
    at its first render (about 35 `memo()`'d swatches that read signals: the
    one sample above the walker), Theme roles −17 KB, Word guess −10 KB,
    Minesweeper −59 KB, Memory match −11 KB, World clock level (its +750 KB
    in the full runs was the hour they ran at). On a host, Colors holds
    16 KB less JavaScript (the walker kept each `memo()`'d element) and
    2 KB more Nim. The ESP32 image: −8,688 B against #1438 (the slots,
    splices and partial in C, Nim and the prelude), −2,016 B against #1413.
    What is left of 4.7 is the change detectors 4.4 and 4.5 replace.
  - **Left (2026-12-20):** the SVG damage machinery and the per-buffer
    records go with 4.4's display list (weighed above, waiting for 3.8);
    the chrome around holes keeps records of its own since 2026-12-20, so
    the records are one kind for every UI until then. The panel's own
    detectors stay, as planned.
  - **Retired with 4.4 (2026-12-20).** The UI's SVG emit (attribute text,
    gradient ids), pixie's kept parses of a node (`reuse`, `parseKept`,
    `forgetParse`, `parsedRows`, a moved viewport's children brought back),
    its scroll compare (`scrollDamage`, `movedAs`, `align`) and the SVG
    node's fields only the layout's output had (a path, an offset, a fill by
    value, an outline's stamp, `opaque`): 32 bytes less in every node of an
    app's JSX tree on a 32-bit board. A kept frame is a list, a UI's or a
    drawing's (an app's own `<svg>`: a list of one item, its elements still
    compared by pixie's `damageRects`), so `renderKept` is one. The panel's
    own detectors stay, as planned.
  - **A drawing, frame after frame (2026-12-21).** The end state has an
    app's `<svg>` parsed into the list's items; what that was for is speed
    (a frame parses only what changed, the compare knows the rest by
    identity), and that came without the items. A drawing get() returns is
    read against the one a kept frame holds (`jsxDrawing`'s `old`, elements
    hashed in C as a UI's are), and pixie takes the elements of the nodes it
    sees again from that frame's kept parse (parseSvg's `spans` and
    `previous`: by node, and by a hash of what the node inherits), so
    `damageRects` finds them the same by their pointers. What a node
    inherits is hashed from the tags and attributes around it, not from
    the parsed properties. With it, a rect over the panel filled with a
    gradient of opaque stops covers it (pixie's `coversOpaque`), so the
    eight samples with a gradient sky or ground keep their frames and
    repaint what changed instead of drawing whole. On the AMOLED 1.75
    (466x466, a render from the console, median of 8, main then this):
    Nixie clock 1,352 → 76 ms, Big typographic clock 1,268 → 188, Analog
    clock face 797 → 227, Word clock 650 → 75, Flip clock 337 → 31, Visited
    World Map 335 → 26 (its parse 263 → 2), Year at a glance 1,087 → 791
    (753 of it its own JavaScript), Countdown 48 → 20. Items per element
    would add an item kind beside `dlSvg` for no further speed: not built.
    A group that moves (the DVD logo) is a new node, and its shapes (paths,
    boxes, circles, pictures) are the elements they were with the transform
    the parse makes, what they inherit times their own: what they inherit is
    hashed twice, with the transforms and without (2026-12-21, pixie's
    `test_svg_previous.nim`). The DVD logo on the SenseCAP stays at its 28.5
    to 29.3 fps: 30 is what it asks for.