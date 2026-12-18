# FrameOS greenfield: the runtime we would build today, and the way there

*Written 2026-12-03 at ee24e9486. The question, as asked: "looking at just
the frameos application itself, if I were to greenfield it and expect to end
up in a similar place (React Native for microcontrollers, loads of apps,
layouts, fast real-time rendering everywhere where possible, highly
optimized for binary file size), what different decisions would you take?"
Read from the tree: `frameos/` and the ESP32 shell under `embedded/esp32`
(the ESP32 runtime is the Nim core plus that shell). Image numbers are the
v2026.11.17 release's `frameos-2026.11.17-esp32-s3-generic-size.json`;
everything else is the code or the docs named beside it. Nothing was built
or measured for this page. Part 1 is the diagnosis and the end state, part 2
the plan. The owner's answer (2026-12-03): mostly agreed; no compressed
binary, and what to do with the flash layout is not decided (decision 8).
A second reading the same day added: where the Nim bytes are, which
decision takes each and what C gives up in containment (decision 1), the
graph's own runtime (decision 3, step 1.7), motion and a render that can be
dropped (decision 4), one description of the API (decision 5), the frame
arena (decision 6), the flash store (decision 10), and the notes under the
steps. Its numbers are the same release JSON unless a source is named.
Part 2's checklist was brought up to date on 2026-12-18, at v2026.12.6
("Where the image is" under step 0).*

# Part 1: where we would start

## The end state the runtime has already found

Six months of measuring have taken the runtime to a destination it was not
built for:

- **The unit is a JSX app.** Of the 163 sample scenes, 111 are one TSX app
  wired into `render/image`, and 100 of those are nothing else (an event
  node, the app, `render/image`). The median sample has three nodes.
- **Cold code is denser as QuickJS bytecode than as compiled Nim**, about
  five times for small modules: the program apps went from 8,650 B of Nim
  to 1,760 B of bytecode (`docs/esp32-image-size.md`). For a big UI app it
  is much less than that (decision 2, "How big that bytecode is").
- **One task owns all scene work**; everything else queues for it (the
  ESP32's render task, learned from the HTTP-task crash of 2026-10-26).
- **The panel buffer is the canvas**, in the panel's own format (RGB565,
  `pfGray4`, dithered at the store).
- **A small native mechanism with the policy in JS** (the web reader: a
  4.3 KB slimmer in the image, the rules in the Browser's JavaScript).

Most of what is hard today is the layers from the earlier stages still under
that destination: Nim app pipelines on a Pi, the node graph as the scene,
SVG as the language between layout and rasterizer, a C shell and a Nim
runtime that each grew a device agent. A greenfield starts from the
destination.

## The decisions we would make differently

### 1. The native side in C, one codebase for the Pi and the ESP32

**Today.** Nim is about 1.5 MB of the 3,401,008-byte image (44 %: the core
1,240,677 with pixie 348,189, the stdlib 119,409, the apps 56,111, the
packages 18,293, the font 61,135). The size work is a fight with Nim's code
generation:

- eleven stdlib and package modules patched for the embedded build
  (`frameos/src/embedded/patched_*`: seqs, tables, malloc, dragonbox, CRC,
  MD5, chroma's names, …), because Nim writes a seq and a table
  implementation per element type;
- passes over the generated C (`drop_nim_dead_checks.py`,
  `fold_nim_inlines.py`, `fold_nim_strings.py`, `fold_identical_code.py`)
  and a hot-module list keyed by generated file names, ROT13'd by nixpkgs'
  Nim, which silently shipped the -O2 modules at -Os until 2026-11-10;
- what is left is Nim's way of doing things, not the work: 148 KB of error
  propagation after calls that can raise a Defect, string literals at about
  twice their text, 22 KB of byte-identical hooks
  (`docs/esp32-image-size.md`, "Rethinking the fundamentals"). The passes
  that would rewrite the generated C further were declined as too magic
  (#1211), rightly, so those bytes cannot be reached from Nim;
- per source line, crudely (comments and `when` branches counted, and a
  line of Nim does more than a line of C): the C shell is 4.9 bytes of
  flash a line, 5.9 with its 55 KB of the string pool; `app_runtime.nim` is
  27.6, `interpreter.nim` 22.0, `event_loop.nim` 22.0, `ui/layout.nim` 18.0,
  the scene settings 29.1. The size doc's 150–250 KB counts only the four
  overheads it could measure, so it is the low end.

Where those bytes are, and which decision takes them:

| Nim in the image | Bytes | What becomes of it |
|---|---:|---|
| pixie: the rasterizer (`paths` 71.9 KB, `images` 37.1), the SVG reader 56.6, the codecs 97.5 (WebP 35.4, JPEG 31.6, PNG 17.6, BMP 7.4, GIF 5.5), fonts | 348,189 | ported (step 5.5) |
| `js_runtime`, of it `app_runtime.nim` 148,215 | 192,750 | decision 5, then ported |
| `utils` (`image` 35.7 KB, `asset_colors` 19.0, `status_screen` 15.2, `text` 12.5, `svg_frames` 8.8, …) | 166,298 | ported, but for the status screen (decision 2) and `svg_frames` (decision 4) |
| `ui` (`layout` 58.7 KB, `events` 27.6, `tailwind` 10.4, `keyboard` 7.8) | 108,115 | replaced by decision 4's C |
| The graph: `interpreter.nim` 76.2 KB, the compiler 24.2, the planner, `Value`, its spool and the app registry 23.8, and the Nim apps 56.1 | 180,383 | decision 3 |
| The built-in scenes (settings 58.9 KB, switcher 21.1) | 80,035 | decision 2 |
| The C↔Nim boundary (`embedded_main` 28.2 KB, `embedded_runtime` 22.9, the glue 15.6, `embedded_scene` 7.9) | 74,620 | gone with the boundary |
| `event_loop` 25.2 KB, `input_state` 24.4, `single_scene_host` 13.7, `scene_rhythm` 7.3 | 70,625 | ported |
| The stdlib and the packages | 137,702 | gone |

So about 443 KB of today's Nim (the UI layer, the graph, the built-in
scenes, the boundary) is replaced or removed by decisions 2 to 4 before
anything is translated, and what a port translates is about 850 KB, 348 KB
of it pixie (step 5).

Beside it, the C shell is 56.6k lines (277,740 B of flash), and about 24k of
them do jobs the Pi does again in about 23k lines of Nim: the cloud client
(`fos_cloud.c` "the mirror of handleSceneEvent in hub_client.nim, token for
token"), the HTTP API, config and settings, the Wi-Fi portal, the frame
page's facts, the store and code hosts, LAN access, the schedule, OTA, the
render loop. The boundary between the two: 49 Nim exports wrapped as 82
`frameos_nim_*` functions, JSON text through 23 of the 48 entry points, one
mutex around every call, eleven `setjmp` guards. On the Pi, Nim refs that
crossed a thread or a `.so` boundary crashed frames four times (the crash
loop of v2026.8.17–.23 in `driver_abi.nim`, the auth cache 2026-09-06,
`getLastPublicState` 2026-09-19, `ExportedScene` 2026-11-24).

**Greenfield.** C for everything native, and the same C on every host: the
engine and the device agent (plane link, HTTP API, settings, scene store,
OTA) written once against a small platform layer (ESP-IDF, POSIX, wasm).
QuickJS, ESP-IDF and every panel vendor are C already, so the boundary goes
away instead of getting thinner. Size work happens in the source, where the
owner wants it. Allocation failure is a return value (decision 6). A host
test compiles in about a second (a Nim test binary is ~6 s of compile, and
there are 357). The size doc estimates a C runtime at 150–250 KB smaller and
calls it "not recommended": as a rewrite. In a greenfield that cost is not
there. The image codecs sit behind one interface (a byte source in, rows
into a target out), so a platform can bring a decoder of its own where it
has a faster one; the decode stays on the device and streaming.

**What C gives up.** Today a Defect (an index out of range, a nil ref, an
overflow) is caught at the C API's entry points and fails a node or a
window, and the owner keeps that (2026-11-18: "not crashing everything is
more important than ever with the windowed desktop modes"). It is paid for:
the checks are 108,624 B (`-d:danger`, measured 2026-12-02) and their
propagation 148 KB. C has no Defect. A fault in native code is a reboot or
a silent overwrite, and no entry-point guard turns it into a failed window.
What stands in for it has to be decided with this decision, not after it:

- app code is JavaScript (decisions 2 and 3), where an exception or a spent
  budget already stops one scene and nothing else;
- every reader of bytes the frame did not make (images, fonts, zips, HTML,
  JSON, a scene set, a plane's message) is written over one checked cursor
  that cannot read past its end, and is fuzzed under AddressSanitizer as
  pixie's decoders are (`make fuzz-pixie`); some of the 150–250 KB is spent
  on those checks;
- a scene's memory is a region (decision 6), so one scene's exhaustion is
  its own;
- the boot guard stays for what is left.

That is less than Nim gives: a wrong index in the layout or the rasterizer
is a crash where today it is a failed node. It is the real weight on the
other side of this decision.

**Why not Rust.** It would have made the thread crashes compile errors. It
also brings the generic monomorphization the seq and table patches fight,
`core::fmt`'s weight, and on the S3's Xtensa a toolchain from Espressif's
fork. With one thread owning the engine (decision 7) and the policy in JS
(decision 2), the native code is small enough for C with the ASan host tests
this repo already runs.

### 2. Native code is mechanism; policy and all UI are JS bytecode

**Today.** The scene settings (58,925 B) and the switcher (21,110 B) are Nim
building UI trees with class strings, so that they work after a scene has
used up the JS heap (`docs/scene-switcher.md`). The price: UI in two
languages, `ui/theme.nim` to restyle the Nim half, `grouped` written again
in Nim beside the desktops' JavaScript, the status screen hand-drawn twice.

**Greenfield.** A system JavaScript runtime with its own heap, set aside at
boot and never shared with a scene. The switcher, the scene settings and the
frame page, the status screen, the store, the terminal are ordinary apps of
the same toolkit, shipped as bytecode in the image (the kit's pipeline,
`tools/prelude_bytecode.nim`). A scene that exhausts its heap cannot reach
it. What must work with no JavaScript at all (a corrupt image, a runtime
that will not start) is a few lines of text drawn natively, nothing more.

That bytecode can run where it lies in flash. QuickJS keeps a function's
bytecode in the buffer it was read from when the read is given
`JS_READ_OBJ_ROM_DATA` and its atoms land on the numbers they were written
with (`JS_ReadObjectAtoms` in `quickjs.c` falls back to a copy when they do
not): a runtime made at boot and loaded in one fixed order gives that.
Today the kit and the preludes are read without the flag (`burrito.nim`,
`runtime.nim` `readProgramKit`), so every context holds its own copy of
their bytecode, about 14.6 KB of it. With the system UI as bytecode the
difference is the system heap's size.

**How big that bytecode is.** Measured 2026-12-04 with the firmware's
QuickJS (`2026-06-04-quickts.2`): each sample's `app.tsx` compiled as a
module with debug info stripped, as `tools/prelude_bytecode.nim` compiles
the kit.

| `app.tsx` of | Source | Without comments and indentation | Bytecode |
|---|---:|---:|---:|
| Calculator | 11,479 | 8,392 | 7,982 |
| Terminal | 20,554 | 15,644 | 13,395 |
| Files | 50,469 | 37,414 | 31,923 |
| Scene store | 66,753 | 47,002 | 38,990 |
| Code editor | 78,789 | 58,808 | 49,731 |

A big UI app is about 0.85 bytes of bytecode for a byte of its source
without comments and indentation (0.6 for a byte of the file). The Nim it
would replace is about 1.0 byte of flash for a byte of source counted the
same way (the scene settings 58,835 → 58,925 B, the status screen 12,867 →
15,200 B). So the program apps' five times does not carry over to UI: they
were small modules, where what Nim writes per module and per type was most
of the bytes. For UI, bytecode saves what JSX saves in text over Nim calls
that build a tree, and about 15 % more.

Estimated from that, with the TSX at 60 to 80 % of the Nim's text:

| In the image | Nim today | As bytecode |
|---|---:|---:|
| The scene settings and the frame page | 58,925 | 30–40 KB |
| The switcher | 21,110 | 12–18 KB |
| The status screen (its native fallback kept) | 15,200 | about 8 KB |
| The kit and the preludes | bytecode already | about 15 KB |
| Together | 95 KB of Nim | 65–80 KB of bytecode |

That is 2 % of today's 3,401,008-byte image, and a saving of 15 to 45 KB,
not a multiple. The reasons for this decision are one UI language and a
system UI no scene can starve; the flash is a small bonus. Unless the read
in place above works, the same 65–80 KB is also held in the system heap.

The store and the terminal are scenes on `/state` today and cost the image
nothing. As bytecode in the image they are 38,990 + 13,395 B, 52 KB more
than today, which is more than the system UI gives back: they stay
installed scenes, unless decision 8 ends on a resources partition, where
bytecode is data like the font.

The same rule for panel drivers: a controller's sequences (init, update,
sleep, busy waits) are data in the driver's source, read by one interpreter,
and a controller's quirks are small functions. #1209 measured −6,560 B for
the long runs alone; it was declined because it rewrote the vendored files
after copying them ("I'd rather update the drivers than hack them after").
As the drivers' own source it is the design.

### 3. The app is the unit; the graph is an editor feature

**Today.**

- A field is declared up to four times: the scene's `fields`, a state node,
  the app's `config.json`, the node's `config`. "Analog clock face" uses 15
  state nodes and 18 edges to feed scene fields into its apps.
- Config values are strings in the JSON (`"showTitle": "true"`), and
  `Value` has 13 kinds (`types.nim`).
- The planner and image fusion (`planner.nim`, `docs/value-pipeline.md`)
  exist to make graph edges cheap.
- The program apps exist in Nim and in the kit's JavaScript, with a test
  keeping `ProgramApps` and `"program": true` equal.
- The scene compiler (24,246 B) runs on the device at every scene start, and
  a deep sleeper parses its program at every wake.
- A scene cannot share code with another: the desktop helpers (`freeSpot`,
  `refit`, `grouped`, `ownIcon`, `Band`, …) are copied into six to eight
  samples and held equal by text comparisons in
  `test_windowed_desktops.nim`.
- What is on the device for the graph is about 180 KB of the image (the
  table under decision 1): the interpreter, though the hosting in it stays
  (layouts, holes, rhythm, pointer routing, keys); the compiler; the
  planner, `Value`, the spool and the registry; the fifteen Nim apps left.
  Around a single app node it is ~7 ms of every render on the SenseCAP
  (`docs/perf-todo.md`, "Still open": "not located").

**Greenfield.** A scene is an ES module package with a manifest: its props
declared once (type, default, persistence, access, role), its permissions,
its needs; code that imports. A visual graph, where one is wanted, is the
editor's, compiled to such a module before it reaches a frame. Packages are
shared and content-addressed on the frame, so a desktop imports one
`freeSpot`. The device keeps the bytecode it compiled itself on flash, keyed
by the source's hash and the engine's version (the safe half of "no compiler
on the device" in the size doc: no bytecode from a plane, nothing to
verify).

What the Nim apps do stays, as natives a module calls: decode into a
target, resample, set text, draw into a rectangle. The planner's fusions
become their arguments (the target is handed to the call by the code that
draws), so nothing is negotiated per edge and `Value` has no reader left.
`docs/perf-todo.md` ("Scene = app directory") put the interpreter out of
the ESP32 image at −120 to −165 KB with the Nim apps behind a bridge, and
called the format a yes and the removal a conditional one: the stored
corpus has to be lowered first, by the planes, as the retired apps'
scenes are (`docs/retired-apps.md`: a backend migration, the cloud at read
time).

### 4. A retained UI tree with React's semantics, reconciled natively

**Today.** Every render runs the app's whole `get()`, and a frame passes
through five representations: the JSX objects, pixie `SvgNode`s
(`js_runtime/jsx.nim`), a `UiNode` tree that is laid out (`ui/layout.nim`),
SVG nodes again with numbers and colours written as attribute strings, and
pixie's element list, diffed for damage (`utils/svg_frames.nim`) and
rasterized. A reconciler has grown in piece by piece (`memo` in C,
`signal()` splices, `UiMemo`, held parses, keyed-style damage matching),
while `docs/ui-todo.md` recorded "No vdom, no hooks, no reconciler" (taken
back 2026-12-08: step 4.2 and 4.3 have begun, behind a per-app switch).
Around it:

- about eight change detectors (SVG damage and scroll moves, `PixelFrame`
  cells, rhythm copies, the 1-bit run compare, the glass copy and ghost
  tiles, IT8951 tile hashes, the Pi's row shadow, FOSB v2 blocks);
- more than 25 rules of the form "a new writer into X calls Y" in AGENTS.md
  (`rhythmForgetCanvases`, `paintPendingBackground`,
  `notePanelCanvasWritten`, `fos_display_mark_written`,
  `withLoadingMarkAway`, `putCursorAway`, …);
- a 4x4 keypad press making 55 layout calls; the DVD logo's paths
  rasterized again every frame (~20 ms, `docs/realtime-todo.md` item 3);
  any scene with more than one render node off the damage repaint;
- five places state can live: scene state, `remember` / `recall`, module
  variables (one render on a memory-short ESP32, the scene's life on a Pi),
  signals, and the kept state of a server-rendered board;
- where a tap goes with the caches in (`docs/perf-todo.md`, the SenseCAP):
  a home-panel toggle was 76 ms on 2026-11-07 (`get()` 11, the walk 3.5,
  layout 8, emit 3, parse 4.5, damage 4.6, raster 24.6, the interpreter
  around it ~7) and 45 ms on 2026-11-24 (raster 15); a Calculator key with
  `signal()` is 20–24 ms. Emit, parse and the damage diff are there only
  because SVG is the language between the stages, and each stage has its own
  cache to know last time's work again (`JsxMemo`, `UiMemo` and its text
  memo, pixie's kept parses, `scrollDamage`'s look at a scrolled box, which
  costs about half of what its move saves on a drag);
- nothing moves without `get()`. An animation is JavaScript every frame
  (5–11 ms of a frame on the S3), and "refs with setters and a native
  `frameos.animate`" is open in `docs/perf-todo.md`. The one motion the
  runtime runs by itself, a flicked box's glide (`ui/glide.nim`), has the
  shape the rest would take;
- a render cannot be dropped. One under way when a finger lands runs to its
  end: `get()` has moved the app's own state on, the canvas is half drawn
  and the damage records describe a frame that is not there ("It would need
  a render to be a transaction it is not", `docs/perf-todo.md`).

The caches have bought most of the time already. What the tree buys beyond
them is the three stages gone, their caches and rules with them, and the
two things above that no cache gives: motion without JavaScript and a
render that can be dropped.

**Greenfield.** JSX creates native nodes. Tailwind stays the one way to
style (the owner's decision of 2026-10-25), but a class string is parsed
once, when a node is made, into a packed style struct. State is a
component's own (`useState`-style hooks, or signals underneath them), so a
change re-runs that component and not the app. Layout keeps dirty flags and
relayout boundaries. Damage has one source: the bounds of the nodes that
changed. A compositor keeps a layer for what moves (a window, a bouncing
logo, a `<Scene>` hole that today falls back to a raster picture), and a
move is a blit. SVG becomes a content type parsed into the same display
list, not the format between layout and rasterizer, so "one rasterizer, one
damage model, one background rule" (the reason for "A UI is an SVG") still
holds. The display list is mostly rectangles, text and images: those get
direct paths in the rasterizer, and general path filling stays for SVG
content.

Motion is the compositor's. A transition or an animation is declared on a
node (Tailwind's `transition-*`, `duration-*` and `animate-*`, none of
which `ui/fos_style.c` reads today) and run natively on a layer's place
and opacity at the panel's rate, with no `get()` per frame. A flick's glide
is the first of them, not a case of its own.

A render is a transaction. Components run and the tree is reconciled, the
display list is built in the frame's arena (decision 6), and nothing on the
panel or in the damage records changes until it is committed, so a tap can
drop a render under way. React's own rule makes that possible: a render has
no side effects, and state moves in handlers and effects. `get()` today
advances a slideshow as it draws it.

The models write the apps (the scene AI on both planes), and models write
React and Tailwind fluently. Components, hooks and keys are less to teach in
`docs/scene-guide.md` than `get(app, context)` with `frameos.remember`.

### 5. A typed, batched bridge with no JSON inside the device

**Today** (`docs/realtime-rendering.md`, `js_runtime/`):

- a call from JS into the runtime is ~125 µs on the S3 (instruction-cache
  misses), and an `app.config` read through its Proxy ~0.3 ms (a native
  call and a `jsonToJS` every time);
- an object from JS goes `JSON.stringify` → `parseJsonBounded`; the app
  prelude has 27 `JSON.stringify` sites;
- about 76 natives (41 for apps, 27 for programs, the JSX and chrono ones);
- events carry `JsonNode` payloads inside the device; the C shell makes
  1,255 cJSON calls;
- the bridge is the largest object the Nim compiler writes into the image:
  `app_runtime.nim` is 148,215 B, twice the path rasterizer (`paths.nim`,
  71,941 B), a hand-written native per call with its own reading of its
  arguments;
- the `frameos` API is written down by hand in three places that a
  generator holds equal: `appTypeDeclarations.ts`, the runtime's object and
  `docs/scene-guide.md` (`generate_scene_guide.py` refuses when they
  disagree);
- three JSON implementations are linked: cJSON for the shell, `std/json`
  for Nim, QuickJS's own.

**Greenfield.** One description of the API generates its TypeScript
declarations, the scene guide's table and the bindings: constant tables in
flash (QuickJS's `JSCFunctionListEntry`) with each function's argument
kinds beside it, read by one decoder. Config and state reach JS as plain
frozen objects, rebuilt only when they change. State stays the host's (it
outlives an interpreter, and other tasks read it), as a flat typed table
and not a tree of `JsonNode` refs. Native resources (images, streams,
videos) are QuickJS class objects holding a pointer, not
`{__frameosType: "imageRef", id}`. Changes to the tree cross once per frame
as a batch. Events are structs with interned names. JSON is the network's
format, read and written at the network's edge, by one reader.

### 6. Memory as budgets, before the first allocation

**Today** (`docs/esp32-memory.md`, `frameos_nim_glue.c`). Nim's allocator
cannot refuse: a failure spends a 1 MB reserve, then longjmps out of the
guarded call, skipping every destructor and `finally` ("Skipped destructors
leak some heap, which beats rebooting"), and the frame restarts once leaks
pass half its baseline. On an 8 MB board a scene is a realm in a shared
runtime, so one scene's out-of-memory abort resets every scene. A frame
makes ~560 allocations and frees on the PSRAM heap, ~5 ms of it
(`docs/realtime-todo.md` item 5), and the largest free block is a walk of
the heap (0.5–2 ms, 5–7 ms when it is fragmented), which per-frame code may
therefore not ask for.

**Greenfield.** Each scene's runtime allocates from its own region, and
closing the scene drops the region whole: nothing to leak. A scene's native
resources (decoded images, streams, layers) are on the scene's own list, so
a region dropped without running JavaScript's finalizers still frees them.
What lives for one frame (layout scratch, the display list, text runs)
comes from a frame arena, one block taken once and reset at each commit: no
heap calls per frame, nothing to fragment, and resetting it is how a render
is dropped (decision 4). Render buffers
come from pools sized at boot from the panel. The system runtime's heap is
set aside (decision 2). Native code sees allocation failure as a value and
says so. A scene that runs out of memory stops alone, on every board.
Contiguity, the lesson learned hardest, is handled by taking the big blocks
first, as the canvas is taken before Wi-Fi today.

### 7. One engine shape on every host; the Pi's system work in its own process

**Today.**

- Two Nim hosts that must keep the same rules: `runner.nim` (many scenes on
  a thread of its own) and `single_scene_host.nim` (the ESP32 and wasm),
  and about 200 `when defined(frameosEmbedded)` branches.
- On a Pi the engine shares a process, and threads, with the HTTP server
  (92 routes), the Wi-Fi portal and supplicant control, upgrades, mounts,
  video and the cloud client: the setting in which refs crossed threads.
- Of the cloud contract's 45 settings keys, 13 apply to both device kinds,
  9 to Linux alone and 23 to the ESP32 alone; per key, the settings were
  written by hand in six places (17.9 KB of the image; one table since
  step 5.3).

**Greenfield.** The engine is single-threaded on every host, as the ESP32's
render task is, and its workers exchange plain messages. On Linux, network,
upgrade and mount management are a separate agent process, or the OS's
(NetworkManager, systemd, an A/B updater), so the engine is the same program
as on the ESP32. Settings are one declarative table (key, type, rule, hosts,
restart) that generates the readers and the validators.

### 8. The flash layout: not decided

**Today.** The wall is the 8 MB layout's two 3520 KB slots
(`embedded/esp32/partitions.csv`: 64 KB of tables, the two slots, 1 MB of
`/state`): 94.4 % used against the owner's 90 % line, 156,976 B over it,
and Bluetooth alone (+184,848) is about the gap. The 16 and 32 MB layouts
(4032 KB slots) are at 82 %. The 4 MB layout is one `factory` slot and no
update over the air. A new image marks itself valid after it boots, and the
bootloader goes back to the slot before when it does not
(`CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`).

**Ruled out (owner).** A compressed binary (2026-12-03: "keeping code in
memory can be wasteful"). Rodata inflated into PSRAM (#1208, 2026-12-02:
"PSRAM is precious"). Features cut to reach the line, Bluetooth on the 8 MB
image among them (2026-12-02: "we still do have 5% of the slot"). Whatever
the layout, code is uncompressed and executed in place.

**Open (owner, 2026-12-03: not sure yet).** Three layouts keep to that:

| | Two full slots (today) | One app slot and a recovery image | Two slots and a resources partition |
|---|---|---|---|
| What it is | as it is | the update is written straight into the app slot by a small image that only joins Wi-Fi, fetches, checks the signature and writes; both executed in place | what is data and the same in both slots is stored once and mapped where it lies (`esp_partition_mmap`: no RAM, nothing inflated) |
| Room on 8 MB | none: 3520 KB a slot | about 6 MB for the app beside a 1 MB recovery image and today's `/state` | about 130 KB out of each slot today (the font 61,135 B, QuickJS's Unicode tables 49,977 B, the CA bundle about 18 KB), and 65–80 KB more once the system UI is bytecode (decision 2), then drivers as data |
| Where room comes from otherwise | the source alone | the source too | the source too |
| Rollback | to the image before, with no network | none: an image that will not start is fetched again, which needs the network | as today for the code; the image must start with the resources from before its update and from after |
| An update | never without a working image | no scene for the length of a download | two writes, in an order that always leaves a pair that works |
| What is new | nothing | a second signed image with updates of its own, written by the running app. The C3 thin client's whole image (1,398,160 B, a render client and every panel driver in it) is an upper bound for it | a second signed artifact and its version; addresses not known at link time (QuickJS's tables through a pointer: a change in quickts); its room taken from `/state` |
| Boards in the field | all | none over the air: a partition table changes at a USB flash only, and while the old layout gets the same image its ceiling is everyone's | none over the air as a partition. As files on `/state` read a page at a time (as the card's fonts are, `filefont.nim`) the font alone could move on every board: the size doc's lever 6, with a native fallback face for a wiped `/state` and 1 MB of `/state` to share on 8 MB |

What would settle it:

- **What the source gives back.** Two of the estimates above are each the
  size of the gap or more: the graph's runtime off the device, 120–165 KB
  (decision 3), and a C runtime, 150–250 KB (decision 1); they overlap,
  since code that is gone is not made denser. The system UI as bytecode is
  15–45 KB beside them (decision 2). None is measured. If they hold, two
  full slots carry every feature of today with room, and the layout is a
  question about the features after that. Steps 1.7 and 3 are the first to
  put a measured number on it.
- **What a feature costs from here.** Bluetooth was 185 KB in one change.
  The slot has 203 KB left.
- **Whether rollback has saved frames.** The firmware does not report that
  it went back to its slot before (`fos_ota.c` only marks an image valid;
  the reboot reason could carry it), so nobody knows how often it has. A
  recovery image gives that up.
- **How many boards a new layout cannot reach.** Every 8 MB board flashed
  so far keeps its table until a USB flash.

Nothing in part 2 waits for this. Every step makes the image smaller under
any of the three, and none builds on one.

### 9. A rule shared with the planes is implemented once

**Today.** 21 fixture corpora (`docs/*-fixtures.json`) and 13 generators
(`frameos/tools/generate_*.py`) keep rules equal across Nim, C, TypeScript,
Python and Swift. The canvas-format rule alone has five or six copies
(`frameos_display.h`). Data generated from one table is cheap and right;
logic ported five times and pinned by a corpus is the expensive part.

**Greenfield.** A rule that is logic (render scale, the canvas format, an
event map's resolution, a scene icon's check, upgrade stops) is a function
of the engine, and its wasm build, which both planes already run for
previews and thin clients, exports it to them. Generated tables stay for
data. A corpus becomes the tests of one implementation instead of the
contract between five. Where a reader cannot run wasm (the iOS app), it
keeps a generated or ported copy.

### 10. A flash store made for scenes, not a file system adapted to them

**Today.** `/state` is SPIFFS, and the scene store is a set of rules for
living with it (AGENTS.md, "One scene at a time on the ESP32"): a lookup by
name is ~0.5 s on the 32 MB boards' 24 MB `/state`, so the store lists the
directory once and never stats per change (256 lookups were two minutes of
a boot); finding what to erase must not walk the partition per block
(`fos_spiffs_gc.c`); a flash write stalls both cores, so writes are paced
around renders and taps by a task of their own. A filesystem bench of
2026-11-29 that is not in the tree yet (`fsbench`: one board, medians of
ten wakes from deep sleep, its columns `mount`, `fs@pic`, `picture@` and
`sleep@`) puts numbers on the read side:

| A wake | SPIFFS | LittleFS | LittleFS, its used size cached |
|---|---:|---:|---:|
| Mount | 1,092 ms | 21 ms | 21 ms |
| Flash time before the picture | 2,568 ms | 600 ms | 182 ms |
| The picture on the panel | 5.03 s | 2.96 s | 2.51 s |
| Asleep again | 7.72 s | 5.68 s | 5.21 s |

A second of every wake is the mount, on a board whose battery is counted in
wakes. The bench's write side and its findings belong in the README's
"Scene storage" when it lands; this page only takes the direction from it.

**Greenfield.** The store's interface is the one `fos_scene_store.c`
already has (one scene put, replaced or removed, a set staged and
committed, the index switched), over storage chosen for it: a file system
whose mount and lookups do not grow with the partition (LittleFS, by the
bench), or a log of records (slots, state, the index) with no names at all.
Either reformats `/state`, which for boards in the field is a migration
behind a required upgrade stop (`docs/upgrade-stops.md`).

## What we keep exactly as it is

- **QuickJS, with TypeScript and JSX parsed in its parser** (quickts:
  +13.2 KB on xtensa against the transpiler's 80–90 KB). Engines of the V8
  or Hermes kind do not fit, and smaller ones do not run real TypeScript
  apps.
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
- **Code uncompressed and executed in place.** The layout around it is open
  (decision 8).
- **One scene written at a time**, to a new slot, with the index switched
  (the store's rules outlive SPIFFS, decision 10).
- **The measuring habit**: the size comment on every PR, the hardware bench,
  the UX bench.

## What we would still not do

- **LVGL or ThorVG.** Measured at +112 KB and about 170 KB, and neither is a
  React-shaped retained tree.
- **Bytecode from a plane.** `JS_ReadObject` trusts what it reads; the
  device compiles its own (decision 3).
- **An image per board.** The panel stays a setting.
- **A compressed image, or code or rodata inflated into RAM** (decision 8).

# Part 2: from here to there

## Rules for the whole way

- **Every step ships alone and keeps every behaviour**; main is releasable
  between any two. Nothing is a long-lived branch.
- **Every step reports its numbers**: the ESP32 image (the firmware-size
  comment), and for anything that touches rendering the bench numbers below,
  and `tools/ux-bench`'s contact sheets for the pictures.
- **New native subsystems are written in C from the start** and called from
  Nim through the boundary that exists. Nim shrinks by replacement, never by
  translating it line by line.
- **Nothing the end state removes gets a new user.** From step 0.2 on, no
  new UI in Nim, no new JSON text across the C↔Nim boundary or into a new
  native, no new copy of a rule in a second language, no new per-key
  settings code, no new helper copied between samples.

## Step 0: decisions and baselines

- [ ] **0.1 Take the decisions this plan rests on** (owner): C as the native
  language, together with what stands in for a caught Defect (decision 1,
  "What C gives up": the standing decision of 2026-11-18 is the one it
  touches); revise two standing decisions in `docs/ui-todo.md`, "A UI is an
  SVG" and "Immediate-mode render … No vdom, no hooks, no reconciler"
  (decision 4); the open decisions at the end of this page as their steps
  come. The flash layout (decision 8) is not one of them: no step waits for
  it.
  - **Taken 2026-12-04** (owner): C is the native language, reached
    **gradually**: Nim stays for now and shrinks by replacement, and may
    stay where its checks are what keep code safe (memory safety: a reader of
    bytes the frame did not make). **Binary size stays the first
    objective.** So what stands in for a caught Defect is, for now, the
    Defect: code that keeps Nim keeps it, and a part moved to C answers
    the question when it moves.
  - **Taken 2026-12-08** (owner): "Immediate-mode render … No vdom, no
    hooks, no reconciler" is taken back, and `docs/ui-todo.md` says what
    stands in its place (a retained tree, components with state). "A UI is
    an SVG" stands for now: the tree of step 4.2 and 4.3 changes what is
    read from an app, not what is drawn, and 4.4 is where it is revised.
  - **Taken 2026-12-19** (owner): a port from Nim to C is worth knowing
    how to make, and is made where it makes the image smaller or the frame
    faster, never only to change the language. At 90 % of the slot the
    image is where it should be: no port starts for its own sake (pixie in
    C, for one), and if room is needed the more obvious wins come first.
    This is looked at again if the image reaches 95 % of the slot. Step 5
    is read that way.
  - Still open: "A UI is an SVG" at step 4.4, and the open decisions below
    as their steps come.
- [x] **0.2 The freeze** above, written into AGENTS.md beside the rules it
  replaces, so a new subsystem does not add to what is being taken apart.
  (2026-12-04: AGENTS.md "Where the runtime is going".)
- [x] **0.3 Baselines**, recorded below ("0.3 Baselines") when taken, on the bench boards
  (`.claude/skills/frame-bench`, booked):
  - image bytes per subsystem: the v2026.11.17 JSON above;
  - a tap on the SenseCAP home panel (76–83 ms of render, 85–90 ms to
    `render:done`), a Calculator key with `signal()` (20 ms), the E1003's
    lift to DU (37–50 ms) (`docs/perf-todo.md`);
  - the JSX DVD Logo Bounce on the SenseCAP (29.5 fps), Hellfire in the
    palette mode (about 25 fps);
  - scene start on a deep sleeper's timer wake (E1002), and a first switcher
    open (385 ms of it filling the glyph cache);
  - PSRAM `min_ever_free` and internal RAM per board, allocations per frame
    (~560);
  - a tap's split by phase with `set debug 1` (`get()`, walk, layout, emit,
    parse, damage, raster, and the interpreter around the app node: ~7 ms
    "not located"), so each step is held to the phase it claims;
  - `get()` alone in an animated scene (5–11 ms a frame): what step 4.6
    takes out of a frame;
  - a photo change in a slideshow on the Indicator (3.7 s for a 640x640
    baseline JPEG, 6.3 s progressive, `docs/realtime-todo.md` item 9): what
    step 5.5's codec port is measured against;
  - a deep sleeper's wake by phase (mount, scene, picture, asleep: decision
    10's table), for steps 1.5 and 6.2.
- [x] **0.4 Delete compiled scenes** (done in 2026.12.0, #1239: every
  scene runs in the interpreter, `docs/nim-to-js-conversion.md` is the way
  across) when `docs/convergence-todo.md` item 1's
  gate opens ("not before December 2026"): one execution model fewer
  (`compiledScenes`, `registerCompiledScene`, `js_app_runtime.nim`, the
  Python→Nim codegen) before the others move.


#### 0.3 Baselines (main 835feeb2b, 2026.12.0, measured 2026-12-04)

All board numbers are from the image `2026.12.0-main-835feeb`. It was built from origin/main 835feeb2b with `~/.frameos-bench/firmware/build.sh` and flashed to each board at 230400 baud: the generic image on the SenseCAP Indicator and the E1002, the 32mb image on the E1003. Boards hang off flasher-one (SenseCAP usb:10, E1002 usb:7, E1003 usb:8). Each was driven through `framebench.console.Console`, and the probe scripts (and their raw output) are kept on the bench host in `~/.frameos-bench/greenfield-baselines/`.

"Isolated" means `set backend http://127.0.0.1:9` for the run, so no backend pull lands in a measured render. Each board's backend was restored afterwards. A median is written as m (min–max, n).

##### Size (decision 1's table, ESP32-S3 generic, 8 MB layout)

Source: the build's `firmware-size.json`, set against the v2026.11.17 release asset `frameos-2026.11.17-esp32-s3-generic-size.json`. The 11.17 column reproduces the doc's existing table.

| What | v2026.11.17 | main 835feeb | Δ |
|---|---:|---:|---:|
| App image | 3,401,008 | **3,420,688** | +19,680 |
| Share of the 3,604,480 B slot | 94.36 % | **94.90 %** | +0.54 pt |
| Over the 90 % line (3,244,032) | 156,976 | **176,656** | +19,680 |
| Free in the slot | 203,472 | 183,792 | −19,680 |
| Nim, total (core + stdlib + apps + packages + font) | 1,495,625 | 1,497,408 | +1,783 |
| · FrameOS core (Nim) | 1,240,677 | 1,244,479 | +3,802 |
| · Nim stdlib | 119,409 | 118,926 | −483 |
| · FrameOS apps (Nim) | 56,111 | 55,190 | −921 |
| · Nim packages | 18,293 | 17,678 | −615 |
| · Embedded font | 61,135 | 61,135 | 0 |
| pixie | 348,189 | 354,885 | +6,696 |
| · paths.nim | 71,941 | 72,191 | +250 |
| · fileformats/svg.nim | 56,574 | 63,468 | +6,894 |
| · images.nim | 37,110 | 36,712 | −398 |
| · webp / jpeg / png / bmp / gif | 35,424 / 31,567 / 17,575 / 7,398 / 5,534 | 35,314 / 31,365 / 17,665 / 7,226 / 5,648 | −110 / −202 / +90 / −172 / +114 |
| js_runtime | 192,750 | 192,457 | −293 |
| · app_runtime.nim | 148,215 | 147,750 | −465 |
| utils | 166,298 | 164,938 | −1,360 |
| · image / asset_colors / status_screen / text / svg_frames | 35,731 / 19,008 / 15,226 / 12,506 / 8,830 | 35,359 / 17,853 / 14,392 / 12,321 / 9,803 | −372 / −1,155 / −834 / −185 / +973 |
| ui | 108,115 | 106,978 | −1,137 |
| · layout / events / tailwind / keyboard | 58,738 / 27,554 / 10,377 / 7,802 | 57,775 / 27,507 / 10,306 / 7,746 | −963 / −47 / −71 / −56 |
| Graph, total | 180,383 | 179,191 | −1,192 |
| · interpreter.nim | 76,231 | 76,042 | −189 |
| · scene_compiler.nim | 24,246 | 24,091 | −155 |
| · planner + values + spool + apps | 23,795 | 23,868 | +73 |
| · Nim apps | 56,111 | 55,190 | −921 |
| · (types.nim, not in the graph row) | 7,915 | 7,922 | +7 |
| Built-in scenes | 80,035 | 80,058 | +23 |
| · settings / switcher | 58,925 / 21,110 | 58,956 / 21,102 | +31 / −8 |
| C↔Nim boundary | 74,620 | 75,358 | +738 |
| event_loop + input_state + single_scene_host + scene_rhythm | 70,625 | 68,782 | −1,843 |
| stdlib + packages | 137,702 | 136,604 | −1,098 |
| QuickJS | 358,678 | 358,289 | −389 |
| fos_* firmware shell (C) | 277,740 | 282,678 | +4,938 |
| String pool | 148,296 | 150,045 | +1,749 |
| Storage (SPIFFS / FatFS / SD / NVS) | 88,691 | 95,535 | +6,844 |
| Display drivers (C) | 86,291 | 90,287 | +3,996 |
| mbedTLS + certificates / Wi-Fi / lwIP / IDF misc | — | 121,162 / 292,428 / 120,104 / 306,074 | −16 / +25 / +72 / +322 |

Since 11.17 the image grew 19,680 B. The growth is storage +6.8 KB, pixie's SVG reader +6.9 KB, the fos shell +4.9 KB, display drivers +4.0 KB and the string pool +1.7 KB. Deleting compiled scenes saved no flash on the ESP32, because they were never in its image.

##### Memory (heapinfo over usb_api, and `status`.memory)

| What | Board | Number | How |
|---|---|---:|---|
| PSRAM free / min_ever_free / largest block | SenseCAP Indicator (8 MB PSRAM, 480x480 RGB LCD) | 3,861,012 / **3,414,420** / 3,801,088 of 8,388,608 | `framebench.benchmarks.heapinfo`, fresh boot (`restart`) on Calculator, 30 s after the first render, isolated, n = 1 |
| Internal free / min_ever_free / largest | SenseCAP | 76,995 / **56,763** / 38,912 | same |
| Internal, malloc-able free / min_ever_free / largest | SenseCAP | 36,028 / 22,300 / 27,648 | same |
| PSRAM free / min_ever_free / largest | reTerminal E1003 (10.3" IT8951, 32mb image) | 5,017,284 / **4,895,196** / 4,849,664 of 8,388,608 (framebuffer reserve 1,314,144) | heapinfo, fresh boot on Analog clock face, 30 s after boot, n = 1 |
| Internal free / min_ever_free / largest | E1003 | 115,567 / **95,463** / 53,248 | same |
| Internal, malloc-able free / min_ever_free / largest | E1003 | 62,104 / 42,000 / 31,744 | same |
| PSRAM free / min_ever_free / largest | reTerminal E1002 (7.3" Spectra 6, EPD_7in3e, 8 MB) | 5,796,160 / **5,333,316** / 5,505,024 of 8,388,608 (framebuffer reserve 192,000) | heapinfo, awake on Big typographic clock 30 s after a `render`. The boot had begun at a timer wake and run several renders (no fresh `restart`), n = 1 |
| Internal free / min_ever_free / largest | E1002 | 77,279 / **49,951** / 38,912 | same |
| Internal, malloc-able free / min_ever_free / largest | E1002 | 37,072 / 20,732 / 21,504 | same |
| Allocations per frame | — | **not measured** | The tree has no allocation-count probe. The ~560 a frame in docs/realtime-todo.md item 5 came from an instrumented build on 2026-10-25, and repeating it needs that instrumentation built again. |

##### Taps and input (LCD: SenseCAP Indicator, ST7701S 480x480 RGB)

All runs were isolated. `touch tap <x> <y>` goes through the touch task. A render line's "render N ms" is the render task's time for the scene, and "done in" runs to the present. Taps with `set debug 1` print the probe split, of which the table gives medians.

| What | Board | Number | How |
|---|---|---:|---|
| Home panel card tap: first render after the tap | SenseCAP | **72.5 ms** (64–82, n = 16 over two runs; one outlier at 282) | Home scene, `touch tap 63 132`, debug 0, 8 taps per run |
| Home card tap: render:done | SenseCAP | **76.5 ms** (68–86, n = 16; outlier 286) | same |
| Home card tap: renders after the first | SenseCAP | two of ~25 ms, then one of ~3 ms | same |
| Home card tap, split (debug 1, taps 2–8) | SenseCAP | scene 79.5 · app 69.5 · get 7.5 · walk 3.1 · layout 7.0 (first tap 10.2) · emit 3.1 · parse 4.2 · damage 24.0 (copy 20.9) · raster 14.0 (first tap 33.8) · native 4.7 · settle 0.3 · persist 0.6 · input 12.4 | probe split on the render line, n = 7 |
| Home card tap, around the app node (scene − app) | SenseCAP | **9.6 ms** (8.7–10.0, n = 7): native 4.7 + settle 0.3 + persist 0.6 = 5.6 located, **~4 ms not located** | same lines, scene − app − native − settle − persist |
| Home card tap, render:timeline | SenseCAP | waited 89.8–95.8 (the tap's hold included) · scene 82–88 · total 175–184 | `render:timeline` JSON, debug 1, n = 8 |
| Calculator key `7` (keys set a signal()): first render | SenseCAP | **62.5 ms** (45–64 typical; 262 once; n = 8) | Calculator sample, `touch tap 69 212`, debug 0 |
| Calculator `7`: render:done | SenseCAP | **67 ms** (50–68 typical; 266 once; n = 8) | same |
| Calculator `7`: the burst that follows | SenseCAP | 2 frames, avg **62 ms** (55–67; 167 once; n = 8) | `render:burst` summary |
| Calculator `7`, split (debug 1) | SenseCAP | scene 66.6 · app 57.2 · get 11.4 · walk 5.2 · layout 7.2 · emit 1.3 · parse 1.6 · damage 21.7 (copy 20.9) · raster 4.4 · native 4.5 · input 4.1 | probe split, n = 7 |
| Calculator `7`, quiet frames in the burst | SenseCAP | app 48–52 · get 2–3 · damage 19–24 (copy 18–23) · raster 6–11 | same |
| Calculator `7`, around the app node | SenseCAP | scene − app 9.1–10.5 (n = 5; two lines skewed by a burst) | same |
| Calculator `7`, render:timeline | SenseCAP | waited 6–10 · scene 52–75 (120 and 293 once) · total 61–83 | debug 1, n = 8 |
| Lift to DU start (render "done in", which ends when the DU waveform starts) | reTerminal E1003 (IT8951, 1872x1404 shown at its 2x render scale) | **80.5 ms** (68–93, n = 8) at debug 0; 80.5 ms (71–93, n = 8) at debug 1 | Calculator sample, `touch tap` at 8 keypad points, isolated. Each logs `it8951: partial fast, N rect(s) up in 5–16 ms (hash 19–21 ms), waveform started` |
| E1003 tap: scene render | E1003 | 26 ms (19–32, n = 8) debug 0; with debug 1 scene 18.0–34.3 · app 12.4–28.3 · get 1.4–1.6 · layout 2.4–3.5 · raster 3.1–16.8 (grows with the display's digits) · native 3.0–3.7 | render line + probe |
| E1003 tap, render:timeline | E1003 | waited 67–68 · scene 21.6–38.0 · update **45.6–58.0** (of which 19–21 ms is the tile hash before the upload) · total 141–162 | debug 1, n = 8 |

##### Animation (SenseCAP Indicator, isolated)

| What | Board | Number | How |
|---|---|---:|---|
| JSX DVD Logo Bounce | SenseCAP | **29.0 fps** (28.7–29.2, 4 windows of 10 s); avgMs 30–31, period 33 ms | `render:animation` lines, debug 0 |
| DVD, get() alone | SenseCAP | **4.5 ms** (4.5–4.6) of app 21.8–22.1, scene 28.8–29.3 | debug 1 `quiet N:` medians, 4 windows of ~280–293 frames |
| DVD, the rest of a quiet frame | SenseCAP | walk 1.6 · parse 3.3 · damage 2.5 · raster 7.6–7.7 · native 2.0; frames that get logged run 37–41 ms (native 8–9.3) | same |
| Pixel toys, Hellfire (palette mode, `frameos.pixels`) | SenseCAP | **32.9 fps** (32.9–33.0, 4 windows of 10 s); avgMs 29–30, maxMs 41–75, period 20 ms | Pixel toys sample, `event setCurrentScene {"sceneId":…,"state":{"effect":"fire"}}`, debug 0 |
| Hellfire, get() alone | SenseCAP | **13.0 ms** (12.9–13.0) of app 22.2, scene 28.5, native 2.3; 31.2–31.3 fps under debug 1 | debug 1 `quiet N:` medians, 4 windows of 311–313 frames |

##### Scene start and the switcher

| What | Board | Number | How |
|---|---|---:|---|
| First switcher open after boot | SenseCAP | **858 ms** first render (814–890, n = 3; the 890 at debug 1), then 174–189 and ~32 ms; wall clock to the last frame 1.0–1.2 s | `restart`, Calculator, then `event sceneSwitcher`. Isolated, n = 3 boots |
| First open, split (debug 1) | SenseCAP | scene 878.7 · app 846.6 · raster 541.0 (glyph 290 × 312 ms) · layout 107.1 · text 65.1 · emit 57.7 · parse 60.2 · get 36.0 · build 37.8 · walk 10.0 | probe split, n = 1 |
| Second open, same boot | SenseCAP | **317 ms** (288–330, n = 3), then 97–105 and ~32 ms | the same boot, back to Calculator, `event sceneSwitcher` again |
| Second open, split (debug 1) | SenseCAP | scene 306.5 · raster 174.2 (glyph 290 × 14.4 ms) · layout 14.8 · text 0.3 · get 40.0 | n = 1 |

##### A deep sleeper's timer wake (reTerminal E1002, Spectra 6, attached to its backend)

The scene is Big typographic clock (refreshInterval 60). Deep sleep and `wakeCheckSeconds 0` were set on the backend's `device_config` and over the console (`set deep_sleep 1`, `set wake_check 0`), so the wake's settings sync keeps them. The board was watched for 9 minutes, and both settings were put back afterwards.

Times are host stamps of the console lines, counted from the arrival of the ROM's `rst:0x5 (DSLEEP)` line, at 0.1 s granularity. The chip's own clock reads about 0.4 s more: `W (4242)` printed at host +3.8 s. The ESP log stamps are given where a line has one.

| What | Board | Number | How |
|---|---|---:|---|
| ROM + bootloader → app loaded | E1002 | **0.74 s** (`I (739) boot: Loaded app`, every one of n = 11 wakes) | ESP stamp |
| SD card mounted | E1002 | **1.50 s** on the chip clock (1.18 once, n = 11) | `W (1502) fos_assets_sd: SD assets mounted` |
| Nim runtime initialized → `wake` event | E1002 | +1.1–1.3 s → +1.5–2.8 s | host stamps, n = 4 |
| Cloud link's boot commands drained | E1002 | `waitedMs` 1,697–1,992 | `cloud:boot_commands` event. The frame has a cloud link and waits for its boot commands before the scene loads |
| Scene loaded (`loadScene … resident`) | E1002 | **+3.7–4.2 s** | host stamps, n = 3 |
| Render start | E1002 | +4.1–4.7 s | n = 3 |
| Scene start on the wake: first render | E1002 | **2,185 ms** (2,120–2,253, n = 4) + dither+pack 484–495 ms; done in 2,912 ms (2,787–3,261) | render line, debug 0 |
| The same scene's render while awake | E1002 | 226 ms + dither+pack 478 ms (n = 1). With debug 1 at the 60 s renders of a deep-sleep-mode frame kept awake by the console: 579–662 ms (n = 4) | render line |
| Wake render, split (debug 1) | E1002 | scene 2,003.9 · app 1,852.7 · raster 1,684.5, of which **card 52 pages in 1,335.8 ms** (the SD card font, read page by page) and glyph 21 × 439.0 ms · prelude 12.5 · compile 109.4 · init 130.5 · native 120.6 · fit 77.7 · get 28.9; render:timeline pass 2,601 · scene 2,726 · before 408 · after 137 · total 5,879 | `set debug 1` kept across the sleep, n = 1 wake. The run was cut short by the restore |
| Awake render split for comparison (debug 1) | E1002 | card 9 pages in 235.5 ms or 2 in 68.0 ms, or none · glyph 21 × 25–77 ms · compile 105–108 · init 160–237 | n = 4 |
| `rst` → `sleep` event (asleep) | E1002 | **+7.1–8.35 s** (n = 3); metrics `uptimeSeconds` 6 | host stamps. Then `wakeInSeconds` 52–55 |
| The same wake with the backend unreachable | E1002 | rst → sleep +10.0–11.3 s (n = 4); scene loaded +4.9–6.0 s, after the failed scenes / settings / commands connects | `set backend http://127.0.0.1:9`, the same scene |

The Spectra waveform is not in these numbers. render:done reports `refresh: updated` 0.1 s after "refreshing display" (timeline `update` 7.5 ms), and the `sleep` event follows at once.

##### Photo change (SenseCAP Indicator, 640x640 JPEG to a 480x480 panel)

| What | Board | Number | How |
|---|---|---:|---|
| Baseline JPEG, 640x640, q85, 70,984 B | SenseCAP | **1,314 ms** render (1,305–1,319, n = 7); done in 1,309–1,323 | One-scene test (`usb_api scene-put`): `data/downloadImage` of a `data:` URL, cache off, into `render/image` (cover). The image comes from `tools/frame-bench/benchmarks/image/make_photo.py`. Renders from the `render` command, 5 at debug 0 and 2 at debug 1. Isolated |
| Progressive JPEG, same picture, 68,523 B | SenseCAP | **1,565 ms** render (1,562–1,574, n = 7) | same |

Not the same path as the old 3.7 s / 6.3 s slideshow figures, which used `localImage` → `zoomPan` from the SD card (Ken Burns). The SenseCAP holds no assets, and usb_api has no asset put, so this measures the decode into `render/image` from a data URL instead. The two are not comparable.

##### Not measured

- **Allocations per frame.** The tree has no allocation-count probe. The ~560 a frame in docs/realtime-todo.md item 5 came from an instrumented build on 2026-10-25.
- **The slideshow's Ken Burns path (`localImage` → `zoomPan`) on the Indicator.** The SenseCAP has no SD card assets, and usb_api has no asset put. The photo rows above measure the JPEG decode into `render/image` instead.
- **A first switcher open on the E1002 / E1003.** It was measured on the SenseCAP only.

#### Where the image is: v2026.12.6 (2026-12-18)

Source: the release asset `frameos-2026.12.6-esp32-s3-generic-size.json`, and
the linker map of a build of the same 3,242,160 bytes for what the asset does
not split. The slot is 3,604,480 B and the 90 % line 3,244,032 B.

| | v2026.11.17 (this page) | v2026.12.5 | v2026.12.6 |
|---|---:|---:|---:|
| App image | 3,401,008 | 3,513,952 | **3,242,160** |
| Share of the slot | 94.36 % | 97.49 % | **89.95 %** |
| Against the 90 % line | +156,976 | +269,920 | **−1,872** |
| Free in the slot | 203,472 | 90,528 | 362,320 |

The image grew 112,944 B from this page to v2026.12.5 (TLS 1.3 +27,776, the
retained tree +10,176, the calls an app paints with (#1307), new boards) and
lost 271,792 B in v2026.12.6, the largest drop of any release. Where that came
from: each row is its PRs' own numbers, measured against main when they
merged, and the last row is what is left of the release's total.

| What | Step | Bytes |
|---|---|---:|
| Graphs on an interpreter in JavaScript (#1373), the scene host without nodes (#1379), the scene reader's own strings and numbers (#1377), the code nodes' time helpers in JavaScript (#1378), the interpreter's bytecode deflated (#1382), the link order (#1384) | 1.7 | −143,392 |
| The switcher (#1240), the settings with the frame page and the status screen (#1386) as system apps | 3.3–3.5 | −58,320 |
| `input_state` (#1322), the class reader (#1324), the dispatcher's rules and a UI's events (#1386) in C | 5.5 | −24,368 |
| Nim's error flag a word and zeroing GCC can see (#1397), five -Os passes off in cold code (#1398, #1403), ESP-IDF's calls through veneer island d (#1399), the link order (#1400) | none | −72,704 |
| The rest of the release, net (the e-paper waveforms, #1248, +17.5 KB among it) | | +26,992 |

Decision 1's table again:

| Nim in the image | v2026.11.17 | v2026.12.6 | |
|---|---:|---:|---|
| pixie | 348,189 | 326,203 | no port yet: #1397 and the cold flags |
| `js_runtime`, of it `app_runtime.nim` | 192,750 (148,215) | 211,327 (169,031) | **grew**, +18 KB in v2026.12.3: the calls an app paints with (#1307), `frameos.measure` (#1286), 2.1's views (#1261); then the graph's one native (#1373). 16,960 B of `app_runtime.nim` is the app prelude's bytecode |
| `utils` | 166,298 | 150,074 | the status screen went to bytecode |
| `ui`, its C counted (`fos_style.c` 6,151, `fos_ui_events.c` 13,447) | 108,115 | 92,893 | the class reader and the event rules in C |
| The graph | 180,383 | 85,465 | `interpreter.nim` 46,498 (the scene host now: layouts, holes, rhythm, routing, keys), the interpreter's deflated bytecode 27,683, `apps` / `values` / `spool` 11,284 |
| The built-in scenes, the status screen now among them | 80,035 | 44,467 | three system apps' deflated bytecode 39,676, `frame_page.nim` 4,791 |
| The C↔Nim boundary | 74,620 | 70,872 | step 5 |
| `event_loop`, `input_state`, `single_scene_host`, `scene_rhythm`, their C counted | 70,625 | 59,529 | |
| The stdlib and the packages | 137,702 | 95,162 | jsony, `std/xml`, `std/deques` and chrono's formatting out, #1397 |
| The font | 61,135 | 61,135 | decision 8 |
| Nim, total (core, stdlib, packages, font) | 1,495,625 | 1,263,908 | −231,717 |

Of the 1,263,908 B, about 55 KB is C in the same archive and 84 KB is
JavaScript bytecode (the system apps 39.7 KB, the graph interpreter 27.7 KB,
the app prelude 17.0 KB), so the code Nim writes is about 1.06 MB, down from
about 1.4 MB on this page. Around it: QuickJS 360,624, the C shell 288,257,
the display drivers 103,461, and ESP-IDF with Wi-Fi, Bluetooth, TLS, lwIP,
storage and libc about 1.03 MB, which no step here touches.

What it says of the estimates:

- **1.7**: −143 KB, inside the −120 to −165 KB of decision 3, with no stored
  scene lowered: the graphs stay and run on 27.7 KB of deflated bytecode.
- **3.3 to 3.5**: −58 KB where decision 2 expected −15 to −45: the bytecode
  is deflated in the image (the settings' 42.0 KB are 21.3 KB), which the
  estimate did not count. Its price is elsewhere: the system runtime's
  256 KB arena of PSRAM, the first settings open after a boot on the E1002
  2,969 ms against the Nim's 1,396 (docs/system-apps.md "What it costs"), and
  no read in place (3.2).
- **5.5**: each module ported came out 21 to 37 % smaller; what reads and
  builds JSON stays the size it was.
- **Decision 1** said the rest of Nim's overhead "cannot be reached from
  Nim". #1397 reached 48 KB of it from a header appended to `nimbase.h`, the
  generated C untouched, so what a port to C still saves is smaller by that.
- **The margin** is 1,872 B under the line: the next feature crosses it again
  unless a step pays for it.

## Step 1: the app as the unit (decision 3)

Independent of steps 2–4; the format changes are the planes' as much as the
runtime's, on both planes.

- [x] **1.1 A scene that is one app.** A scene with an `apps` entry named as
  its entry and no nodes runs that app as the scene: `get()` is the
  picture, `onEvent` hears the events, its fields are the scene's. The
  runtime treats it as today's three-node graph (a degenerate program, or
  none). The editor and both scene AIs write new scenes that way; a script
  converts the 100 samples that are exactly event → app → `render/image`.
  Done when ux-bench's pictures are the same before and after. Such a scene
  should enter no program and no node cache at all: the ~7 ms of
  interpreter around an app node (0.3) is this step's number, and it is
  where it gets located.
  - **In three steps** (`docs/scene-apps.md`), after #1241 built it all at
    once and was closed:
    1. #1268, the runtime: a scene that says `"app": "<key>"` gets no
       program and is rendered by `interpreter.runSceneApp`, held to the
       program of the graph it stands for by rendering every sample that
       could be one app both ways. Nothing sends the form yet.
    2. Both planes hold such a scene as it is written (no nodes); the
       editor and the scene AIs write it; a runtime from before step 1 is
       sent the graph it stands for, the one place a graph is made from an
       app, the store's `scenes.json` route for a frame with no plane
       included (#1241 missed it).
    3. The samples that could be one app are written as one.
  - **Done (2026-12-15)**, the three: the runtime (#1268); the editor
    (#1269), both planes (#1272), the scene AIs, frames with no plane and
    the store's zips (#1274), the browser previews (#1277); and the 108
    samples that were one app already (#1316). The samples that need more
    than one app stay diagrams (AGENTS.md, "Which samples are one app").
  - **Not taken: finding the shape in a graph** (#1264, closed).
    `scene_compiler.singleApp` took any graph of the shape for one app:
    code to detect what will not exist once such scenes say `app`.
  - **On the board (SenseCAP, A/B in turn, `~/.frameos-bench/greenfield-baselines/ab-1.1/`):**
    the program around the app node was 2.8 ms of a key (scene − app 9.6 →
    6.8 ms, its `native` 4.5 ms gone) and 90 ms of a scene's start (1,682 →
    1,592 ms, half of it the compile). A key's whole render moves 1 ms,
    inside the spread: the "~7 ms not located" of 0.3 is mostly not the
    program, it is the render around every scene (5.9 ms left), for step 2.
- [ ] **1.2 Fields declared once.** An app's fields default to the scene's
  fields of the same name; the editor stops making a state node and an edge
  per field, and a converter removes those that only forward a field
  ("Analog clock face": 15 state nodes, 18 edges).
  - **Not taken (2026-12-07, #1241 closed).** Built as: a JS app's field
    its node neither sets nor wires reads the scene's field of that name,
    live (~1 KB of the image), both planes giving a runtime from before it
    the state node and edge back. It changes what a scene already on a frame
    does by a name match (an app field left at its default starts reading an
    unrelated scene field of the same name), and it is one rule in three
    languages. Open: a binding the editor writes explicitly, or one the
    planes lower to edges, so that the device keeps reading edges.
- [ ] **1.3 Typed config values.** Numbers and booleans as JSON numbers and
  booleans in scenes.json; the runtime reads both forms while frames in the
  field get old scenes.
  - **#1266** (2026-12-07): the editor saves and compares values typed
    (`sceneValues.ts`, `typedSceneForSave`, `docs/scene-value-fixtures.json`),
    and the cloud's scene lint asks the AI for the typed form. Every
    supported runtime already read both, so nothing is lowered and the image
    is unchanged. The samples keep their values as text.
- [ ] **1.4 Shared packages.** A scene app can `import` from
  `@frameos/<package>`, resolved by the module loader from packages on the
  frame, content-addressed (a scene lists what it needs by name and hash);
  a plane sends a package once per frame, as it sends assets. On an ESP32
  they live on `/state` beside the scene slots and count in
  `hardware.storage`. The first package is the desktops' helpers: delete the
  six to eight copies and the copy checks in `test_windowed_desktops.nim`.
  - **Not started (2026-12-04)**, sized: the thirteen functions the copy
    checks pin are 15.3 KB of source once and 82.0 KB across the eight
    desktops, 66.7 KB repeated. A frame holding one desktop gains nothing
    from a package; one holding several gains about 15 KB of source and
    its bytecode per extra desktop. The work is the scene store's (a package
    beside the slots on `/state`, counted in `hardware.storage`), both
    planes' pushes, the editor and the store, more than this step's PR.
- [ ] **1.5 A bytecode cache on the device.** The bytecode the device
  compiled for a scene's program, its apps and its packages is kept on
  storage, keyed by the source's hash and the QuickJS, quickts and kit
  versions, and read at the next start. Measure the deep sleeper's wake
  from 0.3; on an ESP32 it is a cache, never part of the scene's set.
  - **Measured, not built (2026-12-04).** On a host (x86, `-d:release`) the
    246 JS modules of the samples compile in 167 ms and read from their
    bytecode in 9.4 ms (18x), the largest (the Code editor's 79 KB
    `app.tsx`) 8.2 ms against 0.24 ms; the bytecode is 83 % of the source
    (2.58 MB against 3.11 MB). On an ESP32 the cache is a file read, and a
    SPIFFS lookup by name is ~0.5 s on the 32 MB boards' `/state`: more than
    a small scene's compile. So the win needs the S3's own compile time and
    a store that finds the file without a lookup (the scene store's one
    directory listing): wait for the deep sleeper's wake by phase (0.3).
- [x] **1.6 Decision: the program from the plane.** Port
  `scene_compiler.nim` to the shared TypeScript, pinned to the Nim one by a
  corpus of programs, and let scenes arrive with their program. The device
  compiler can leave the image (−24 KB) only once a frame with no plane
  (store installs) and the Code editor on the frame have a compiler
  elsewhere; until then it stays, and 1.5 makes it cheap.
  - **Measured (2026-12-04):** the compiler at a scene start is about 45 ms
    of the SenseCAP's 90 ms around a one-app scene (1.1). The compiler
    and what only it reaches are 24,694 B of the image
    (`embedded/esp32/tools/cut_reach.py`, #1265, over the linker map and the
    objects' relocations, cut at `compileScene`). The decision stays open:
    a frame with no plane and the Code editor still compile on the frame.
  - **Proposed in its place (2026-12-08, with 1.7's first step): lower a
    graph to an app, on the public API.** A program from the plane is
    today's kit program. Its natives (`g r s ei …`) and the kit are the
    firmware's own, so a plane that ships programs makes them a contract
    between every plane and every firmware in the field, for a format 1.7
    then removes. The other target is the one decision 3 names: the graph
    compiled to a scene that is one app (1.1), whose module does what the
    program's glue did by calling `frameos` as any app does. That contract
    exists and is versioned already (the scene guide, the declarations), a
    runtime from before a call keeps getting the graph (1.1 lowers the other
    way for the same reason), and it is 1.7's "its nodes are calls" done
    once instead of twice. The compiler for it is written once, in
    JavaScript: it then runs wherever a scene is saved (the editor, the
    cloud, a backend through the node it already renders with) and, for a
    frame with no plane and the Code editor, in the frame's own QuickJS
    (the compiler was ported to JavaScript once, kept as bytecode in the
    image: −7,152 B and +0.1 s a graph scene's start on the S3; never
    merged). The owner's to take.
  - **Settled by 1.7 (2026-12-16):** neither. A graph runs as it was sent,
    on the interpreter, so no program is made anywhere, the device's
    compiler is out of the tree, and nothing is lowered.
- [x] **1.7 The graph's runtime off the device.**
  - **Done (2026-12-16), another way than planned:** the graph stays, on the
    frame and in scenes.json, and nothing lowers it. What runs it is an app in
    JavaScript, an interpreter shipped as bytecode
    ([graph-interpreter.md](graph-interpreter.md)), over the calls any app
    has. The compiler, the planner, the node cache and the Nim apps are out of
    the tree: the S3 image is 99 KB smaller
    ([esp32-image-size.md](esp32-image-size.md), "The graph's old runtime"),
    no plane converts anything and no stored scene changes. The lowering below
    was built too (#1308, a graph written as an app): 112 KB, with a converter on both
    planes and on every frame, and scenes that came back as code. What follows
    is the record.
  - **As it was put:** the compiler is
  24 KB; what runs the graph is the rest of the 180 KB (decision 1's
  table). Once a graph arrives as a module (1.6), its nodes are calls: the
  fifteen Nim apps become natives a module calls with the target to draw
  into (decode, resample, text, split), and the planner, `Value`, the node
  cache and the registry have no reader. `docs/perf-todo.md` put it at −120
  to −165 KB. It waits for three things: the stored corpus lowered by both
  planes (as retired apps are, `docs/retired-apps.md`), firmware in the
  field still sent what it reads, and the samples' pictures unchanged
  (the fusions the planner gave must come out of the calls: a decode into
  the canvas, no second image). Take it before step 5.5: what leaves here
  is never ported.
  - **Measured (2026-12-04):** cutting the image's call graph at the
    compiler, the graph's entry points (`sceneGraph`, `ensureProgram`,
    `programNative`, `cacheLookup`, the planner) and the Nim apps'
    (`initApp`, `getApp`, `runApp`, `setAppField`) leaves 159,401 B
    unreachable: the compiler 24.8 KB, the interpreter's graph half
    18.6 KB, the Nim apps and what only they reach 76.6 KB (the fifteen
    apps, `utils/text`, the resampler's paths), the planner 7.8 KB. Inside
    the −120 to −165 KB of `docs/perf-todo.md`. What the calls must keep
    (decode, resample, text, split as natives) comes back out of that.
  - **Started (2026-12-08): a scene that is one app stands on that app
    alone, and the apps-only build.** After 1.1 such a scene had no program
    but still stood on its graph: three nodes, a `render/image` Nim app to
    draw it, the planner's plan for its one edge. Now its start makes the
    one app and `runSceneApp` does the rest (`docs/scene-apps.md`: the
    canvas offered, `get()`, an error painted, the picture placed by
    `utils/place_image.nim`, which `render/image` draws with too), held to
    the scene's graph as before. Nothing on that path reaches the graph, so
    the runtime builds without one: `-d:frameosNoGraph`
    (`interpreter.GraphRuntime`, a `when` at each of the ten calls into the
    graph, no definition fenced), in which a scene is an app or does not
    start. No release is built so: it is this step's measure, and
    `test_scene_app_only.nim` is compiled so, so that a one-app scene never
    grows a way back into the graph.
    - **Image (ESP32-S3 generic, 8 MB layout, main 6d2a6aab9 at
      3,451,728 B):** the default build **+768 B** (the scene's own start
      +417; `runSceneApp` +233, which no longer borrows the graph's hint and
      field helpers; `placeImage` +461 against −454 in `render/image`). The
      apps-only build **3,276,096 B: −175,632 B**, 90.9 % of the slot
      against 95.8 %, 32.1 KB above the 90 % line. The call graph's cut gave
      159 KB; the build drops 16 KB more. Where it went: the Nim apps and
      their loaders 47.4 KB, the interpreter's graph half 26.4, the compiler
      24.3, `utils/text` 12.4, `app_config` / `cache_key` /
      `app_capabilities` / `node_config` 11.0, table instances 8.4, the
      planner 7.7, the kit's bytecode 7.2, spool and `Value`'s readers 6.1,
      the registry 5.4, the resampler 4.3.
    - **On a board (reTerminal E1002, the apps-only image in ota_0, then
      2026.12.2 back):** the graph scene it held does not start (`Scene
      big-typographic-clock is a node graph: this FrameOS runs only scenes
      that are one app`); Clock and Calculator written as one app start and
      draw (first render 720 and 1,266 ms, Calculator's next 173 ms).
  - **What the graphs left are made of** (the samples at 6446514f5: 163
    scenes, 111 one app, 52 graphs; nodes, and in how many of the 52):

    | Node | Nodes (scenes) | As a call from an app |
    |---|---|---|
    | state | 258 (46) | `app.state.<field>`: there |
    | an app of the scene's own | 94 (41) | another of the scene's apps run with a config: **not there** |
    | `render/image` | 63 (43) | a picture over the canvas at a placement: the native is `placeImage`, **no call yet** (`<img>` is the JSX way) |
    | code | 64 (28) | the snippet, as it is |
    | `render/text` | 21 (17) | **the open one**: `utils/text` and its app are 17.5 KB as a native; as JSX text the typesetting, and so the picture, changes |
    | `logic/nextSleepDuration`, `setAsState`, `ifElse`, `breakIfRendering`, `data/parseJson` | 52 | `setNextSleep`, `setState`, `if`, a check, `JSON.parse`: there |
    | `render/split` | 12 (7) | a loop over rectangles of the canvas: needs a target that is a view of it, **not there** as a call (`<Scene>` and holes have it natively) |
    | dispatch, the other events (button 10, keyDown, textInput, wheel) | 23 | `frameos.dispatch`, `onEvent`: there |
    | `data/downloadUrl`, `downloadImage`, `localImage` | 9 | `fetchText`, `fetchImage`, `loadAssetImage`: there |
    | `render/color`, scene, `data/qr`, `render/zoomPan` | 12 | a fill and `<Scene>` are there; a QR code and the resampler (4.3 KB) are **not** |
    | `data/chromiumScreenshot`, `rstpSnapshot` | 2 | a Pi's alone, never in this image |
    | a node's cache | 33 nodes | a value the module keeps (`remember`, or its own variable while the interpreter lives) |

    `render/gradient`, `svg`, `opacity`, `data/newImage`, `resizeImage` and
    `rotateImage` are in no sample.
  - **The route from here**, each step its own PR with its image delta:
    1. *(done above)* the one-app scene on its app alone; the apps-only
       build as the measure.
    2. The calls the table lacks, as `frameos` API (a new native is C, per
       the freeze): another app of the scene, a picture placed, a view of
       the canvas, text. Each comes back out of the 175 KB, so each says
       what it cost, and `render/text` is decided there: the native, or
       the pictures.
    3. The lowering (1.6's proposal), held by rendering every sample both
       ways as 1.1 was, the other way round: the graph on its program
       against its lowered app, pixels and log lines.
    4. The image drops the graph: both planes send every runtime that reads
       the calls the lowered scene, the store serves it, and a frame's own
       stored scenes are lowered at a required upgrade stop
       (`docs/upgrade-stops.json`) before the reader goes.

## Step 2: the bridge (decision 5)

In Nim where the code is Nim today, written to carry over to C.

- [x] **2.1 `app.config`, `app.state`, `app.frame` as frozen objects**, built
  when they change (a generation number) instead of a native call per
  property read. Measure the 0.3 ms read and a Weather frame.
  - **Done (2026-12-07):** no generation number: a scene's state and an
    app's config already change only by a value replaced, so
    `syncAppViews` keeps the values each view was built from and makes the
    view again when one of them is not the same node (`JsonView.moved`);
    `app.frame` keeps its plain values (`FrameView`) and makes them again
    when one moves, its live ones (battery, storages, the scene list) stay
    getters. An object read from a view is a copy the app may change (the
    Files sample changes its `spot` and saves it). `setState` marks the
    state view and the next read of `app.state` makes it (once, not at every
    write). A view is made when the app first reads it (the app object's
    getters), so a call that reads none costs nothing. `context` is one
    object an app keeps, the prelude setting only the values a call
    changed (`contextArgs` hands them in the call's arguments) (a tap's render sets none); its payload, `nextSleep` and canvas
    are getters. The Proxy, `jsGetAppConfig`, `jsGetAppState` and
    `jsGetAppKeys` are gone.
  - **Host (x86, `-d:release`, per call into an app):** an empty call 0.5 →
    2.1 µs (the context object made per call is 1.6 of that), ten
    `app.config` reads 2.3 µs → nothing, ten `setState`s of an object
    25 → 15 µs. A call that reads eight values is even on the host; on the
    S3 a native call is the expensive part (0.3 ms a read).
  - **On the board (SenseCAP, A/B in turn against greenfield-step1
    7e51cc5, `~/.frameos-bench/greenfield-baselines/ab-2.1/`):** a
    Calculator key's `get()` 11.2 / 11.7 → 10.4 / 10.4 ms, its whole render
    inside the spread (64.5 → 66 ms, ±5). The scene's start was 14 to 22 ms
    slower in both rounds (1,616 / 1,625 → 1,638 / 1,638 ms), all of it in
    `init` outside the compile (69 → 87 ms). The image: +1,056 B (the
    views' builders and the walker, 4.9 KB of Proxy natives and stringify
    paths gone).
  - **The start, located (2026-12-07, timers around init's parts and
    micro-benchmarks on the SenseCAP):** the first call into each app made
    all three views, 5 to 8 ms an app (the frame view's builder alone
    1.8 ms: 28 keys at ~15 µs a property, getters and a freeze), and every
    call made its context, 0.65 ms. A native call from JS is ~0.12 ms on
    the S3, `frameShown` 62 µs, a 7-key object literal ~0.1 ms. So the
    views are made when first read and `context` is kept and changed in
    place. On the board after it (A/B in turn, two rounds,
    `ab-fix/`): a Calculator key's render is even with greenfield-step1,
    and the scene's start is +35 ms of ~1.6 s where it was +44 (compile
    +14, the same source parsed, so placement or GC; `init` +19; the first
    `get` +17). The host's Calculator bench is 3% slower. Reduced, not
    gone: the rest is in the prelude's getters and the views' first
    reads, and the next lever is fewer natives per first read. The image:
    +1,728 B against greenfield-step1 (+672 against this step before the
    fix).
  - **The first reads, located (2026-12-09, on main 6d2a6aab9: a
    collection counter and a timer per call and per view on the debug
    render line, the SenseCAP, three starts a build in turn,
    `~/.frameos-bench/greenfield-baselines/ab-gc/`):** against main the
    whole start was even (1,732 → 1,725 ms) and the compile is placement
    (691 → 682 ms for the same source, and 691 again in the next build);
    both builds run the same two collections in it. What was slower is the
    first `get`, 62 → 81 ms: the prelude made `app.state` four times in a
    start (a desktop sets its state as it reads it), 3.5 ms a time, and
    `app.frame` twice, 5 ms a time, 24 ms where main's reads of the same
    values were 3.3. Each build of the state converted every window and
    icon the desktop holds and walked the result again for its getters,
    and a read of one copied it again in JavaScript. So the runtime makes
    the views with QuickJS's own calls (`buildValuesView`,
    `buildFrameView`, `show`: a property defined, no loop of the
    prelude's), and an object or an array is a getter bound to its view
    and key (`burrito.newBoundFunction`, `jsGetAppView`) that converts it
    when it is read, once. The same six views: 3.6 to 4.2 ms and 2.7 to
    3.3 ms in all, the first `get` 64 ms, the start 1,720 ms; a
    Calculator key's render 70 ms as before, its `get` 12.5 → 11.5. What
    is left of the start is the context's first fill, ~1.5 ms an app
    (`init` outside the compile 38 → 42 ms). A view an app kept past a
    change reads its objects and arrays as the runtime holds them now,
    its plain values as they were. Builds without the timers, in turn
    (main, this step before, now): the first `get` 58.9 → 81.8 → 59.0 ms,
    the start 1,716 → 1,732 → 1,699 ms. The image: −32 B against this
    step before it (the prelude's builders gone, 880 B of text, for the
    native ones), +1,536 B against main before the step.
- [x] **2.2 Options read straight off the JS object**, as `jsx.nim` reads a
  tree, retiring the `JSON.stringify` → `parseJsonBounded` natives one by
  one (27 sites in the app prelude).
  - **Done (2026-12-07):** `jsPlainToJson` (`runtime.nim`) reads a plain
    object, an array and the scalars as `JSON.stringify` with the apps'
    replacer would, and hands anything stringify treats its own way (a
    Date, a `toJSON`, a Map) to stringify. The log arguments, `dispatch`,
    `setState`, `getSetting`, `httpRequest`, `fetchImage`, `fetch`'s init,
    `canvas`, the streams, the asset calls, `openLines` and `video` take
    objects; `fetchImage` answers an object. Text stays where the far side
    is text: `storeAction` and the frame / code / transfer ops (the host
    hooks take JSON), `remember` (kept as text), an HTTP body.
- [ ] **2.3 Images, streams and videos as QuickJS class objects** with a
  finalizer, instead of tagged ids into `runtime.images`.
  - **Not taken (2026-12-07):** the ids are how a render's images are
    capped (`MaxKeptImages`, the thumbnails' 48) and let go at the end of a
    call; a finalizer frees an image when QuickJS collects it, which on an
    ESP32 is later than the render that made it, and a scene's images then
    count against the next. It goes with step 3.6's per-scene list of what
    a scene holds, which can free a class object at the scene's end.
- [x] **2.4 Events typed inside the device.** An envelope carries a struct
  (the name's index in the contract, a typed payload for input and every
  contract event); a JS listener gets an object built as a JSValue; a
  `JsonNode` remains for a custom event's free payload and at the network.
  - **Done in part (2026-12-07)**, `docs/events.md` "Input as values on
    every host": every envelope carries its contract id (`EventId`,
    generated, the firmware's `fos_event_id_t` the same numbers) and the
    dispatcher's policy, allow-list, command case and lane rules read it;
    input rides the lane as values (`InputEvent`, `input_event.nim`) on
    every host, the ESP32 and the wasm preview included, and its JSON is
    made at delivery only when a listener exists (`input_state.applyInput`).
    The two doors (values, JSON) share their cores (`pointerInput`, `key`,
    `button`), and `test_input_state.nim` pins them to the same deliveries.
    **Not done:** a JS listener still gets its payload as a `JsonNode`
    turned into a JSValue (waits for 2.1's objects); a non-input contract
    event's payload is still a `JsonNode`.
- [x] **2.5 The C↔Nim entry points without JSON** where C builds JSON for
  Nim to parse (known events in `send_event`, the palette, colours,
  keyboard layout, event map setters). The boundary is narrower before
  step 5 removes it.
  - **Done in part (2026-12-07):** the ESP32's touch panel, keys (gpio
    edges, the crown's and the toggle's presses) and Bluetooth keyboard and
    mouse hand the dispatcher a `fos_input_t` (`fos_events_dispatch_input`,
    `frameos_nim_send_input`): no payload written or parsed on the render
    task. JSON is written only where an event leaves it (`fos_input.c`: the
    relay to a plane that renders the frame, the queue from another task),
    byte for byte the producers' old text (`tests/test_fos_input.c`). The
    status screen's facts are a `fos_status_info_t`. Image: **+4,752 B**
    against greenfield-step1 7e51cc502 (+6,528 before the two doors shared
    their key and pointer cores): `enqueueInput` 0.9 KB (the lane's
    coalescing, the Linux struct lane now on the ESP32 too), `applyInput` +
    `pointerInput` 1.2 KB, `fos_input_json` 1.3 KB, `buttonFromPayload`
    0.1 KB net, the envelope's larger hooks 0.6 KB. **Not done:** the
    accelerometer stays JSON (its task is not the render task, so its events
    are queued as text anyway); the palette, colours, keyboard layout and
    event map stay JSON documents read once when they change (they are
    stored as text, and parsing them in C would only move the parse).
- [x] **2.6 One description of the `frameos` API.** A table of every call
  (name, argument kinds, result, permission, the hosts that have it)
  generates `appTypeDeclarations.ts`, the scene guide's API section and the
  check `generate_scene_guide.py` runs today against the runtime's object.
  When the natives move to C (5.5) the same table generates their binding
  tables and argument decoding, so `app_runtime.nim`'s 148 KB is ported as
  the work each call does and not as 76 hand-written readers of arguments.
  Start it here: every native 2.2 touches gets its row.
  - **Done (2026-12-07)**, `docs/frameos-api.json`: the 56 published members of
    `frameos` (`ops` a namespace of five), `app`, the 28 `app.frame` keys and the
    globals, each call's overloads with its arguments and result by kind (what
    a binding reads off the value: string, number, object read field by field,
    an image or stream reference, a typed array, ...) and by TypeScript type,
    an options object written one field a line as `fields` of their own kinds,
    the permission it takes and the hosts where it does its work; the async
    API (`frameos.sleep`, `useFetch`, `fetch`, the timers, `AbortController`)
    is in it as `published: false`. `generate_frameos_api.py` writes
    `frameosApi.gen.ts` (the `app`, `frameos` and globals declarations,
    byte for byte what was written by hand) and refuses when `sceneAccess.ts`
    would not detect a permission the table gives; the scene guide adds a
    table of what is not on every frame or takes a permission. The regex
    check of the prelude in `generate_scene_guide.py` became
    `test_frameos_api_table.nim`, which asks the runtime itself (its
    `frameos` object and `ops`, `app`, `app.frame`, the context against the
    events contract, the globals). A fourth copy, the cloud AI context's
    hand-written declarations (stale: it had no `dispatch`, `canvas`, `frame`,
    `store`, ...), now reads the guide's. 0 B of the image: nothing
    in the runtime changed. What 5.5 adds: the natives' names beside each
    row and binding tables generated from the kinds.

## Step 3: the system runtime and memory (decisions 2 and 6)

- [ ] **3.1 Measure, then decide** (owner, "PSRAM is precious"): a QuickJS
  runtime per scene with a hard budget on an 8 MB board (about 155 KB each,
  two windows there) against today's realms (about 40 KB each); and the heap
  a system runtime needs to draw the switcher and the frame page. One
  candidate to measure: part of the 1 MB emergency reserve, which step 3.6
  needs less of, becomes the system runtime's heap.
  - **The system runtime's half, answered (2026-12-17):** an arena of 256 KB
    of PSRAM reserved at boot, a floor and not a ceiling: what does not fit
    spills into PSRAM while there is room and is given back when the app
    goes (docs/system-apps.md "Where it runs", "What it costs": the settings
    fill it, the switcher over 256 scenes spills 141 KB). A runtime per
    scene is not measured.
- [x] **3.2 The system runtime**: made at boot with its own heap, never
  shared with a scene, running the built-in scenes. The status screen keeps
  a native text-only fallback for a runtime that will not start. Try its
  bytecode read with `JS_READ_OBJ_ROM_DATA` (decision 2): it is the first
  thing loaded into a new runtime, so its atoms can land where they were
  written, and its bytecode then takes none of the heap 3.1 sizes. The kit
  and the preludes of every scene context are the same experiment, worth
  up to 14.6 KB a context.
  - **Done with #1240 (2026-12-17)**, docs/system-apps.md: the system
    runtime's context is made with the first system app and kept for the
    life of the process, in the arena 3.1 sized; the switcher, the settings
    with the frame page and the status screen run in it, and the status
    screen's fallback is the firmware's lines of 5x7 text. **The read in
    place was not taken:** the image holds the bytecode deflated (flash
    first), so a start inflates it into PSRAM with the ROM's tinfl and
    QuickJS copies what it reads into its heap. The preludes are still read
    as a copy per context (the kit went with 1.7).
- [x] **3.3 The scene switcher as a JSX app** in it, shipped as bytecode:
  the same pictures (ux-bench, every board), the same keys and taps
  (`device_ux.py`). Delete `system/sceneSwitcher/scene.nim` and the Nim
  `grouped`. Done 2026-12-17 (#1240): −3,120 B, docs/system-apps.md.
- [x] **3.4 The scene settings and the frame page** the same way; the frame
  page's hooks (`frameSettingsRead` / `Apply` / `Action`) become natives of
  the system runtime alone. Delete `system/sceneSettings/scene.nim` and
  `ui/theme.nim`'s Nim half. Done 2026-12-17: **−40,144 B** on the S3 image
  by itself (the app's bytecode is 42.0 KB, 21.3 KB deflated).
  `ui/theme.nim` stays: its `role` is what `look=` dresses any app's
  element with, the settings' among them. The hooks
  stay what the Terminal's `frameos.frame` reads too; what only the page
  asks (the layouts, a layout's own settings, the service keys typed on the
  frame, a scene's live state) is `frameos/frame_page.nim`, operations of
  `frameos.frame` a system app alone is given. What it costs to run is in
  docs/system-apps.md "What it costs": the arena full and up to 57 KB past
  it while the page shows.
- [x] **3.5 The status screen** the same way, its fallback native. Done
  2026-12-17: **−15,056 B** by itself (bytecode 10.7 KB, 5.7 KB deflated),
  an ESP32's status screen and its setup hotspot's screen one app. The
  fallback is the firmware's lines of 5x7 text, which were there for the
  boards with no runtime: a status screen that did not draw fails its
  render, and they show (docs/system-apps.md "The plain status screen").
  Expected for 3.3–3.5: −15 to −45 KB of flash, from the bytecode measured
  for the samples (decision 2, "How big that bytecode is"). The program
  apps' ratio gave −35 to −60 KB, and the size doc −35 to −42 KB when the
  two were 53 KB (they are 80 KB now); both took small modules' density for
  a UI's. The switcher (3.3) is the first measured number: if its bytecode
  is not under its 21,110 B of Nim, this step is for its other reasons
  alone.
- [ ] **3.6 Per-scene heaps**, if 3.1 says so: a scene's runtime allocates
  from its own region, closing it frees the region, and running out stops
  that scene alone while the system runtime says why. The longjmp is then
  for native allocations alone. The region is one block taken from PSRAM at
  the scene's start, with an allocator of its own behind `JS_NewRuntime2`,
  and its size is the scene's budget (what `js.memoryLimitMb` counts
  today). Two things to settle in the same change: a region dropped whole
  runs no finalizers, so the scene's native resources (2.3's images, streams
  and videos) are on a list of the scene's and freed from it; and a region
  cannot grow, so a desktop's windows are sized when they open
  (`windowLimit` already counts them by the PSRAM the panel leaves).
- [ ] **3.7 Native allocations that can fail**: render buffers and layout
  pools sized at a scene's start from the panel; `makeRoomForBlock`'s rule
  for every allocation the size of an input; the emergency reserve shrinks
  as paths stop needing it.
- [ ] **3.8 A frame arena.** What lives for one frame (layout scratch, the
  display list of step 4.4, text runs) comes from one block taken once and
  reset at each commit, written in C with step 4's code. Measure the ~560
  heap calls a frame (0.3) and the largest free block after a soak: per
  frame code then neither allocates nor fragments.

## Step 4: the retained tree (decision 4), in C

The largest step. Each item is new code in C behind the existing JSX entry,
switched on per scene until it carries every sample, then the old path goes.

- [ ] **4.1 Typed style.** A class string is interned and parsed once into a
  packed style struct (what `ui/fos_style.c` reads today, read once); the
  layout reads structs; what it emits carries numbers, not attribute
  strings (`docs/ui-todo.md` item 6).
  - **Begun (2026-12-16, #1324, under 5.5):** the struct is there and read
    in C (`ui/fos_style.c` into `fos_box_t` / `fos_text_t`, the layout's
    `Box` and `Text`). Not yet: a class string is still read each time the
    layout makes its node (`readClasses`), not once when the node is made,
    and what the layout emits still carries attribute strings.
- [ ] **4.2 Component state** (begun 2026-12-08, see below). Hooks with React's rules (`useState`,
  `useReducer`, `useMemo`, keys), kept natively per component instance, so
  they outlive an interpreter torn down between renders; a change re-runs
  that component alone. `signal()` becomes the implementation or stays the
  fine-grained form. UI state stops living in `remember` / `recall` and in
  module variables; the scene guide says so and the AI evals run
  (AGENTS.md, "AI scene chat"). What "kept natively" can hold is the
  decision inside this item: a value that outlives its interpreter is a
  copy of it (JSON, as `remember` keeps one today), so a function, a class
  instance or a native resource in state does not survive, and a deep
  sleeper pays the copy at every render. Either state is limited to what
  copies and the guide says so, or `useState` lives with the interpreter
  and a second hook keeps what must survive. With 3.6 an awake frame no
  longer tears a scene's interpreter down for memory, which leaves the deep
  sleeper as the only case.
- [ ] **4.3 The retained node tree** (begun 2026-12-08, see below):
  components' output reconciled into it
  by key and position (in C, where `memo` already is); dirty flags and
  relayout boundaries; a keypad press lays out the key, not 55 nodes.
- [ ] **4.4 A display list between layout and rasterizer**: rectangles,
  rounded rectangles, borders, text runs and images drawn by direct paths;
  `<svg>` content parsed into the same list and filled by pixie's path code
  (or its successor). Damage is the old and new bounds of the nodes that
  changed; `svg_frames.nim`'s list diff goes, and so does the SVG emitted by
  `ui/layout.nim`. The list is built in the frame arena (3.8) and the panel
  and the damage records change at one commit, so a render under way when a
  finger lands is dropped and started again with the tap in it
  (`docs/perf-todo.md` "A render that is already running is not stopped
  for a tap"). It needs components that render without side effects: the
  guide says so, and the samples whose `get()` moves state on as it draws
  (a slideshow's index) move it in a handler or an effect.
- [ ] **4.5 Layers**: what moves (windows, a `<Scene>` hole that would fall
  back to a raster picture, a transform) keeps its pixels in a layer within
  the panel copy budget (`SceneRhythm.embedImage`'s); a move is a blit. The
  DVD logo is a sprite (`docs/realtime-todo.md` item 3).
- [ ] **4.6 Motion without `get()`.** Transitions and animations declared
  on a node (`transition-*`, `duration-*`, `ease-*`, `animate-*`, a
  `style` transform and opacity) and run by the compositor on a layer at
  the panel's rate; the flick's glide (`ui/glide.nim`) and the scroll move
  become cases of it. On a panel that is not `fast` a transition is its
  last picture, as a glide is its stop. New API: the scene guide, the
  declarations and the AI evals. This is the open "refs with setters and a
  native `frameos.animate`" of `docs/perf-todo.md`, with the classes as its
  first form.
- [ ] **4.7 Retire** the UI's path through `SvgNode`s in `jsx.nim`, the
  change detectors the tree replaces, and the "a new writer calls Y" rules
  that go with them. The panel's own detectors stay: the glass copy and the
  ghost tiles, the IT8951 hashes, `PixelFrame`, FOSB v2.
- Targets against 0.3: a tap's render on the SenseCAP toward the 15–35 ms a
  native toolkit was estimated at; DVD Logo Bounce at the panel's rate; the
  image no bigger than today's JSX layer (+37.3 KB when it came) for the
  same features. By phase: emit, parse and the damage diff are gone (they
  were 12 ms of the 76 ms toggle); layout is the changed node to its
  boundary; `get()` is one component; raster is what it is today (15–25 ms
  of that toggle), so the floor of a tap that repaints a card is the
  raster of the card.
- Tried and parked, not to be tried again without a new reason
  (`docs/perf-todo.md` "Not on the ladder"): JSX lowered to templates with
  holes ("Blocks", #682 and #684: a tap went 74.5 → 79.5 ms on the SenseCAP
  for +15.4 KB, though it halved a laptop's walk) and a structural digest
  per JSX node. Both sped up the walk, which is 3–5 ms. Everything in this
  step is judged on the board.
- **Begun 2026-12-08: 4.2 and the first half of 4.3**, behind an app's
  `"jsx": "tree"` (off by default, no sample switched; `docs/jsx-ui.md`
  "The retained tree"). What is there: the tree in C (fibers matched by key,
  else place and type, `get()` its root component), `useState`,
  `useReducer`, `useMemo`, `useCallback`, `useRef`, signals subscribing any
  component, and only the nodes of what changed read again, every other
  node the object it was. The decision inside 4.2 is taken the second way:
  **hook state lives with the interpreter**, and `app.state` /
  `frameos.remember` keep what must outlive one, as before. What is not:
  `useEffect` and context, relayout boundaries (the layout still starts at
  the root and takes back what node identity tells it), and everything from
  4.4 on, so emit, parse, the damage diff and the raster are untouched.
  - Flash: **+10,176 B** on the generic ESP32-S3 image (3,451,728 →
    3,461,904, 95.76 % → 96.04 % of the slot). About 4.9 KB of today's
    image is the classic `memo()` slots and splices this replaces, which go
    when the tree carries every sample: about +5.2 KB then.
  - SenseCAP, in turn, one tap's render in ms (debug 0; two rounds, n = 16), a 10 × 10
    grid of cells a tap toggles, written four ways:

    | The grid written as | ms | get | walk | layout | emit | parse | raster |
    |---|---|---|---|---|---|---|---|
    | plain components, module state (a whole `get()`) | 115.5 (111–140) | 20.4 | 31.3 | 20.2 | 8.4 | 4.5 | 11.4 |
    | `memo()` and a `signal()` per cell | 50.5 (47–76) | 2.1 | 1.7 | 10.1 | 8.7 | 4.5 | 11.4 |
    | `useState` in each cell, the tree | **50** (48–73) | 2.1 | 1.9 | 9.9 | 8.8 | 4.6 | 11.4 |
    | the plain one, the tree switched on | **83** (79–108) | 35.3 | 1.8 | 9.7 | 7.7 | 4.6 | 11.1 |

    Component state reaches what `memo()` and signals reach, written as
    React is written; an app that changes nothing but the switch gets a
    quarter off, from a walk and a layout that see what stayed. **Its
    `get()` got slower, 20.4 → 35.3 ms**: reading a hundred components into
    the tree costs 15 ms more than running them where they are written
    (about 37 µs a fiber on the S3), and that is the next thing to cut.
    The first cut is in: the tree keeps the atoms an element is read by
    (`type`, `props`, `key`, `length`) instead of looking the names up per
    element, 37.3 → 35.3 ms for +96 B (three rounds against two, in turn).
    The other 15 ms are not in the names.
  - The standing samples under the Windows 98 desktop, two rounds each in
    turn (main, the branch, the branch with the tree forced on for every
    app, `-d:frameosJsxTreeAll`):

    | ms a tap's render (debug 0) | main | branch, tree off | tree on for every app |
    |---|---|---|---|
    | Calculator key | 62, 63.5 | 62, 62 | **56.5, 57.5** |
    | Home card | 72.5, 72 | 74, 74 | 73.5, 74 |
    | DVD Logo Bounce, fps | 29.2, 29.2 | 29.2, 28.6 | 29.2, 28.6 |

    The Calculator, plain components and a whole `get()` a key, gains from
    the walk and the layout (5.1 → 0.2 ms, 7.1 → 4.4 ms) and pays in `get()`
    (11.9 → 12.8 ms). **Home did not improve**: it is `memo()` and signals
    already, and under the tree its `get()` is 2.5 ms more and its walk 2 ms
    less. It also reads 1.5–2 ms slower on
    the branch with the tree off; the split puts that in the raster (17–18
    ms against 14.5–16.7), which nothing here touches, so the likeliest
    reading is code that moved (125 more long calls until `link_order.txt`
    is made again). The DVD logo is where it was: it is step 4.5's. With
    the tree kept for the desktop and three scenes, 22 to 36 KB less PSRAM
    was free.
  - Next, in the order the numbers give: the tree's own reading (props
    compared without listing them is the next try); relayout boundaries
    (layout 10 ms and emit + parse 13 ms of that 50 ms toggle are for one
    cell of a hundred); `useEffect`; then the samples, a few at a time.

## Step 5: one engine shape, one native language (decisions 1, 7 and 9)

Since 2026-12-19 (0.1) a port in this step is made for what it gains: a
smaller image or a faster frame, measured, and not to have one native
language. At 90 % of the slot nothing here is started for its own sake;
it is looked at again if the image reaches 95 %.

What this step translates is what steps 1 to 4 left. Of today's Nim, the UI
layer (108 KB), the built-in scenes (80 KB) and the C↔Nim boundary (75 KB)
are replaced or gone by then, and the graph's runtime (180 KB) too if 1.7
is taken: about 443 KB that is never ported. What is left is about 850 KB
of Nim's output, 348 KB of it pixie (decision 1's table). The order below
is by that table: the biggest pieces that stay are pixie, the bridge and
`utils`.

- [ ] **5.1 One host.** `runner.nim` takes `single_scene_host.nim`'s model
  (one owner of scenes, windows and their lifetime), while both are still
  Nim, so the port has one host to port.
- [ ] **5.2 The Pi's system agent in its own process**: the portal,
  supplicant control, upgrades, mounts and the privileged worker leave the
  engine's process, which keeps one thread for scene work and I/O workers
  that exchange plain values.
- [x] **5.3 Settings as one table.** The cloud contract's `settings` (type,
  rule, profiles, restart: already there) generates the readers, the
  validators and the appliers in C and Nim; delete the per-key code
  (17.9 KB).
  - **Done (2026-12-07)**: `embedded/esp32/settings-store.json` is 74 rows
    (every scalar setting: field, type, NVS key, console name, contract key,
    frame.json key, flags), the contract gives each its range, enum and
    restart, and `generate_cloud_contract.py` writes them into
    `fos_settings_store_gen.h` (a generator that refuses an esp32 contract
    key no row and no `byHand` reason carries). `fos_settings_table.c`
    (pure, host-tested: 5,705 checks) walks it in the places the per-key
    code was: the defaults and NVS load / save (`fos_config.c`), the
    console's `set` (`cmd_set`), the backend poll (`fos_settings_apply`),
    the cloud's `set_settings` (`ws_handle_set_settings`, which now restores
    RAM too when it refuses), the change log line
    (`fos_settings_describe_changes`) and the hello's `hardware` report. What
    is really per key stays by hand beside the walk: presets, rotate,
    scaling, render scale, colours, palette, time zone, event map, buttons,
    the USB disk's folder and file, admin login, TLS, pin lists. The ESP32
    S3 image: 3,459,488 → 3,454,176 B (−5,312: the per-key code −11.0 KB,
    its strings about −1.9 KB net, the table and its walker +7.6 KB). On the bench SenseCAP a
    console `set`, a bench-backend push and a reboot all held, and the
    previous image read the NVS it left unchanged. The Linux side was a
    table already (`validateContractSetting`, `frameApiKeyMap`); the Nim
    half of "C and Nim" is that. `fos_http_status_json` (the `usb_api
    status` document, about eight settings among its facts) and the frame
    page's apply (`fos_frame_settings.c`, per-key hardware conditions) are
    left as they are.
- [ ] **5.4 The device agent in C on both.** The ESP32 shell's plane-facing
  modules made portable behind a platform layer (HTTP serving, a WebSocket
  client, TLS, storage): the cloud client first (`fos_cloud.c` replaces
  `cloud/*.nim` on the Pi), then the scene store, then the HTTP API (the
  Pi's 92 routes against the ESP32's 33 or so: what is the Pi's alone stays
  there). Upgrades stay per platform behind one interface.
- [ ] **5.5 The engine's remaining Nim in C, leaf first**, each port
  replaying the tests and corpora that pin it today: the image codecs with
  pixie's image tests and fuzzers as the oracle (keeping streaming decode);
  one font reader for any byte source, in place of `opentype.nim`,
  `filefont.nim` and `indexedfont.nim`; `input_state` and `event_loop`
  against `docs/event-fixtures.json`; the program natives; what is left of
  `app_runtime.nim`, from 2.6's table. Three rules for every port:
  - a reader of bytes the frame did not make goes over the one checked
    cursor and gets a fuzzer before it replaces the Nim one (decision 1,
    "What C gives up"); the Nim version, with its checks on, is the oracle
    the fuzzer compares with while both exist;
  - the codecs go behind one interface (a byte source in, rows into a
    target out, a budget), 97.5 KB of pixie today. Before porting the JPEG
    decoder, measure it against a decoder the platform can bring (the
    photo change of 0.3): the port is the fallback every host has, not
    necessarily what the S3 runs;
  - a module that is -O2 today because its loops are the frame rate
    (`FRAMEOS_NIM_HOT_MODULES`) is benched on a board against its Nim
    version before the Nim one goes, in turn on one board.
  - **So far (2026-12-18): four modules, −24,368 B** on the S3 image
    (`input_state` −8,864, the class reader −3,168, the dispatcher's rules
    −6,192, a UI's events −6,144), each 21 to 37 % smaller than the Nim it
    replaced. The Nim left around each is what reads and builds JSON, the
    same size as before.
  - **The pilot (2026-12-12): `input_state.nim`**, the first Nim module
    ported to C (`frameos/src/frameos/input/fos_input_state.c`, one file for
    every host; the Nim module is its JSON, geometry and keyboard side). On
    the S3 image: 3,414,464 → 3,405,600 B, **−8,864** (2026-12-16). The
    module was 23,987 B and is 15,173: 7,846 of C and 7,327 of Nim, 37 %
    less. The rules alone halved (about 16 KB of Nim, 8 of C); the JSON side
    is as big as it was, and goes only when a payload is no `JsonNode`.
    One table of fields reads a JSON event into the struct and writes the
    struct out as JSON.
    Held to the Nim module it replaces: ten million random inputs through
    both doors made the same events, key order included, and ASan found
    nothing. Two things to look for in the next one. A width: an `int` of
    Nim's is 64 bits on the host it was tested on and a C `int` is 32, so
    the fuzzer feeds the ends of both. A rounding: Nim's `inMilliseconds`
    goes towards zero and the C went down, which showed in 3 of 8 million
    inputs, and in the first ten thousand once the fuzzer gave two events
    one stamp. What is different on purpose: at most 12 pointers and 8 keys
    are kept (the Nim lists had no end: a caller that never sent an `up`
    grew them), a label is held to 47 bytes, and a pointer that changes its
    type inside a press held at an edge says the new one. The state is 2.9 KB.
  - **What it says of the rest.** It is the kind case: values in, values out,
    no scene. Of `event_loop.nim`'s 26,852 B, 11.4 KB read and build scene
    JSON and would be calls back into Nim, so about 5 KB is what its port
    gives before the payloads are values. The modules to take next are the
    ones that work on values: the layout (59 KB, step 4's anyway).
  - **The second: the class reader (`ui/tailwind.nim`)**, on the S3 image:
    3,405,600 → 3,402,432 B, **−3,168** (2026-12-16). The layout is taken from
    its leaf, and this is 4.1's typed style: `ui/fos_style.c` reads a class
    string into `fos_box_t` / `fos_text_t`, which the Nim layout uses as its
    `Box` and `Text` (the module asserts in C that they are, field by field).
    A class that sets one field is a row of a table, so a new one costs its
    name and four bytes. What the layout asked of a class string besides
    (`hover:`, `group`) is one pass over it, and its cache of 128 answers is
    gone. 2.4 million random class strings read as the Nim reader read them,
    the samples' own among them; ASan clean. The module with those questions
    was 11.1 KB and is 7.9, 29 % less.
    On the rotary CrowPanel reading classes is no faster and no slower: a cold
    open of the Kitchen sink builds in 9.1 ms (12.0), of the Calculator in 5.5
    (4.7), a focus moved in 1.5 (1.4).
  - **Measure and place, drafted and not taken yet** (`layoutFlex`,
    `layoutAbsolute`, `layout`, `minContentW`): 8.3 KB of Nim, and a draft in C
    (compiled for its size, never run) is 6.5, a fifth less and not a third:
    it is float arithmetic with little of Nim's own around it. So the big part of the
    layout's 58 KB is not to be had by translating it: it is in what builds
    and emits SVG nodes, which 4.4's display list drops.
  - **The third: the dispatcher's rules (`event_loop.nim`)**, on the S3
    image: 3,375,216 → 3,369,024 B, **−6,192** (2026-12-17), where the note
    above said about 5 KB. `frameos/src/frameos/dispatch/fos_dispatch.c` (one
    file for every host, 1,597 B) has what goes by an event's number, its
    origin and plain values: the two lanes and their order, what a full lane
    drops, which queued event a newer one replaces, what a waiting caller
    hears, a render's own dispatches and the render owed, a key or a touch
    on a dark or a locked screen, the pulls that make safe mode. The Nim
    module was 27,892 B and is 20,494, and nothing else uses `std/deques`
    now (737 B).
    What the queue and the input gate took: 8,076 B of Nim, now 3,885 of
    Nim and 1,597 of C, a third less. The other half of the saving is Nim
    that stays and is written smaller: an event waiting is one allocation
    whose head is the C's (the envelope was a value copied through a
    generic queue: the copy, move and duplicate hooks of it and of the
    host's callbacks were 1.1 KB), a log line is built by one helper where
    each was a `%*` literal with its own error path (2.2 KB of the module's
    object file), and what a device made as values carries no name until a
    log line wants one.
    **Not taken, with the reason:** the routing (`process`, `deliver`,
    `deliverInput`, 2.8 KB) is a switch whose every branch calls the host or
    a scene, and a verdict from C would leave the switch where it is; the
    event maps and the key bindings (`mapped`, `bound`, `boundIn`,
    `namesPair`, 1.7 KB) match rules that are JSON against a payload that is
    JSON; the built-in scenes and scene selection (7.0 KB, a third of what
    is left) read and build scene state. Those wait for payloads that are
    values, as the note above said.
    The boundary: the C sees no JSON. An event's name is its `EventId`, and
    the gate asks for the four texts and two numbers it reads of a payload
    by field number (`GateFields`), through three callbacks.
    Held to the module it replaces: main's `event_loop.nim` and the new one,
    side by side in one program on one settable clock, were fed the same
    random frames, event maps, scenes and sequences (named events from every
    origin with the ends of both `int` widths in their payloads, a device's
    values, bursts into lanes of 1 to 256, drains with a budget, ticks,
    `dispatchNow` from inside a handler, scenes that throw, dispatch and
    switch); every host call, log line, answer and counter was compared as
    text. Three million sequences (195 million steps) the same, and ASan
    found nothing in 300,000 more. The fuzzer found one thing the reading
    had not: "pointer input was lost" is the input state's flag, which a
    cancel of every pointer and a reload clear, so the lanes set that flag
    by its address and keep none of their own.
    What is different on purpose: the keys and touches that woke a dark
    screen are 8 and 12 at most, the oldest forgotten (the Nim lists had no
    end, and a key whose release never came stayed in one for good), and a
    key is told from another by its first 47 bytes; a payload's `pointerId`
    or `pin` past a 32-bit `int` is held to its range where the Nim raised
    (read, not run: the hosts it was tested on are 64-bit).
    On a host an event through the loop costs what it did: a scene's event
    queued and delivered 0.48 µs (0.47), a move by name 2.0 (2.05), a
    device's move as values 1.25 (1.3), a move that replaces a queued one
    0.13 (0.14).
    The lock that sleeps (#1385) landed on main while this was open and
    brought the dispatcher new rules, in Nim. They went where its rules are
    at the merge: when a locked screen's marks show and for how long
    (`fos_dispatch_hint`, `_hint_left`, `_marks_shown`, `_take_marks`), which
    key or touch brings them (the gate's `FOS_GATE_HINT`) and what a drain
    asks to be drawn (`fos_dispatch_take_render`), the clock handed in. What
    reads the `screenLock` payload and the frame's map stayed
    (`setLock`, `restoreLock`, `lockWakes`). The fuzzer was pointed at
    main's new module with the lock's payloads, calls and state added to
    what it compares: twelve million sequences (778 million steps) the same.
    On the E1002 the merged image locks, brings the marks at a key and at a
    touch in an 11 ms render that keeps the lock's picture, takes them away
    again and unlocks.
  - **The fourth: what an event does to a UI (`ui/events.nim`)**, on the S3
    image: 3,375,216 → 3,369,072 B, **−6,144** (2026-12-17). The rules of
    the pointer and the keys over JSX UIs are `ui/fos_ui_events.c`, one file
    for every host: what a press captures, a drag and the glide after it
    (`ui/fos_ui_glide.h`), the keyboard on the screen, a field's caret and
    selection, the keys' ring, the timers. The Nim module is what is left:
    which UIs there are, an event's JSON read once into a struct, a field's
    text, a handler's payload and its call. It was 27,481 B and is 21,777:
    14,034 of C and 7,743 of Nim, 21 % less. The rules were 19.7 KB of Nim
    and are 14.0 of C, 29 % less and not the pilot's half: they are branches
    on a UI's state with little of Nim's own around them. What is left in
    Nim reads and makes JSON, which is as big as it was.
    Nothing is copied for the C and it keeps nothing of its own: a UI's
    regions, its `UiInput` and what the module keeps of it between events
    are the Nim objects, read where they lie. The header's structs are
    Nim's field for field, asserted in C as the class reader's are, a seq
    and a string by their length and their payload.
    Held to the Nim module in one program with it: 60 million events in
    random sequences (presses, drags, flicks, many fingers, keys, timers,
    wrong payloads; over made-up regions and over real layouts of random
    trees) gave the same answers and the same handler calls with the same
    payloads, and left the same state after every one, each float by its
    bits. The same with a 32-bit `int` (the wasm build under node) and under
    ASan. The fuzzer reaches all but four of the C's 1,230 lines.
    What it found. A hang in the Nim module: the space bar's drag knows "no
    pointer" as −1, so a `pointerMove` of pointer −1 with a field focused
    walked the caret by a width of 0, 2^63 steps; the C returns. And two
    rules of Nim's number types that a port has to copy to be equal to the
    bit. A template with `float32` parameters does not convert a `float`
    argument: one hit test ran in doubles where the template was used and
    in floats inside a proc. A `float32` times a literal with a point
    (`h * 0.45`) is `float` arithmetic. In floats alone the C is 1.2 KB
    smaller and differs at the last bit of a box's edge: not taken.
    Different on purpose: at most 12 presses are held at once (the oldest
    pointer's go; the Nim list had no end), the clock is read once an
    event, and a name is read to its first zero byte.
    On a host an event costs 0.05 to 0.15 µs more (a drag of 200 moves
    45 → 56 µs, 200 typed keys 71 → 125): its fields are all read before
    the rules run, where the Nim read the ones it came to, and its name is
    looked up in a list. Reading only the fields its kind needs gave a fifth
    to a half of that back for 48 B of image, and the first try missed one
    (a long press on a slow panel is a click, which reads shift; the fuzzer
    said so in 7,000 sequences): not taken. Not timed on a board.
- [ ] **5.6 The last Nim module out**: the Nim toolchain, the patched
  stdlib modules, the passes over generated C, the hot-module list by file
  name and `nimble.lock` go; the wasm build is emscripten over the C. The
  size doc's estimate for this whole step is 150–250 KB less.
- [ ] **5.7 Decision: shared rules from the wasm build** (decision 9). The
  cloud calls the engine's exported functions; the backend through the
  node-run wasm it already uses for renders, or a wasm runtime of its own;
  iOS keeps its generated copies. Start with the canvas-format rule.

## Step 6: drivers as data, and the store (decisions 2 and 10)

Independent of steps 1 to 5; either can go first.

- [ ] **6.1 One e-paper interpreter**: the vendored drivers rewritten at
  their source, one by one, as sequence tables plus each controller's
  quirks, each checked against its bus trace (the harness #1209 built). The
  same for the LCD controllers' init tables.
  - **The runs, done (2026-12-11):** in the 73 vendored drivers the
    firmware links, every run of five or more constant sends, waits and busy
    waits is a table in the driver's own source (218 of them), read by one
    `DEV_Sequence` (`DEV_Sequence.c`, 107 B) through the driver's own
    functions, on the Pi and the ESP32 alike
    (`frameos/src/drivers/waveshare/README.md` "Sequences"). Every one of
    those drivers is held to the bus trace it had before, as written and as
    the ESP32 build folds it (`test_epd_bus_traces.py`,
    `epd_bus_traces.json`: 90 traces of init, clear, display, sleep and the
    partial waveforms). The ESP32-S3 image: 3,482,848 → 3,478,784 B
    (**−4,064**, the drivers −4,162). The LCD controllers' inits were
    tables already (`k_st7701s_init`, `k_co5300_init`, …).
  - Left: the quirks. What a table cannot say (a busy wait between two
    controllers, a LUT sent from an array in a loop, a window from the
    panel's size) is still the vendor's code, controller by controller, and
    FrameOS's own drivers (`it8951.c`, the X4 Pro's, the SSD2677) are their
    own.
- [ ] **6.2 Decision: `/state` off SPIFFS.** Land the filesystem bench's
  findings in `embedded/esp32/README.md` "Scene storage" first, its write
  side included (a scene put under a tap, the erase stalls, wear), and its
  flash cost on the size comment (SPIFFS is 19.7 KB of the image). Then
  the store behind `fos_scene_store.c`'s interface moves; boards in the
  field migrate `/state` at a required upgrade stop
  (`docs/upgrade-stops.json`, component `esp32`), keeping their scenes and
  scene state, or are told plainly what a reformat loses.
  The rules that are about flash and not about SPIFFS stay: a changed scene
  goes to a new slot, the index is switched, writes are paced around
  renders.

## Open decisions, in the order the steps need them

The last column is where each stands on 2026-12-18.

| Decision | Step | What it weighs | Where it stands |
|---|---|---|---|
| C as the native language | 0.1 | 150–250 KB (the low end) and one codebase against a port that takes most of a year | **taken** (2026-12-04): C, reached gradually, Nim shrinking by replacement; since 2026-12-19 a port only where it gains space or speed, looked at again at 95 % of the slot |
| What stands in for a caught Defect | 0.1, with the one above | a wrong index in native code is a crash, not a failed window: app code in JS, checked readers and fuzzers, regions, against the containment the owner kept on 2026-11-18 | **taken** (2026-12-04): for now the Defect; a part moved to C answers it when it moves |
| Retained tree and hooks replace "A UI is an SVG" / "no reconciler" | 0.1 | the reasons for both (one rasterizer, one damage model) are kept by the display list | **half**: "no reconciler" taken back (2026-12-08); "A UI is an SVG" open until 4.4 |
| Fields declared once | 1.2 | one declaration a field against a rule in three languages, lowering on both planes and a changed meaning for scenes already on frames (#1241, closed) | open |
| The program compiled by the plane, or a graph lowered to an app on the public API (proposed 2026-12-08) | 1.6 | −24 KB against frames with no plane and the Code editor on the frame; lowered, the compiler is JavaScript and runs on the frame too | **settled by 1.7** (2026-12-16): neither |
| The graph's runtime off the device | 1.7 | −175 KB measured (the apps-only build, 2026-12-08), less the calls a lowered graph needs, against lowering the stored corpus on both planes and keeping every picture (`render/text` the hard one) | **done another way** (2026-12-16): the graph stays and runs on an interpreter in JavaScript bytecode, −143 KB with nothing lowered |
| A runtime per scene on 8 MB boards | 3.1 | about 115 KB of PSRAM more per window against one scene's OOM resetting all | open, not measured |
| The system runtime's heap | 3.1 | PSRAM held for good against UI in two languages and 15–45 KB of flash | **taken** (2026-12-17): a 256 KB arena of PSRAM; the system UI is JSX, −58 KB |
| What state survives an interpreter | 4.2 | state limited to what copies, on every frame, against two hooks to teach | **taken** (2026-12-08): hook state lives with the interpreter; `app.state` and `frameos.remember` keep what must outlive one |
| Shared rules from wasm | 5.7 | a wasm dependency in the backend against five copies and their corpora | open |
| `/state` off SPIFFS | 6.2 | a second of every deep sleeper's wake against a migration of every board's state | open |
| The flash layout | none waits for it | decision 8's table: rollback and every board in the field against room | open |

## How we know we are there

- One native language on the device, and one engine host.
- No JSON inside the device; JSON at the network alone.
- The system UI is JavaScript bytecode in its own runtime.
- A scene is a module with a manifest, sharing packages; the device keeps
  the bytecode it compiled.
- A tap re-runs the components whose state changed and repaints the nodes
  that changed; a render under way is dropped for it.
- What moves between two states moves without JavaScript.
- A scene that runs out of memory stops alone, on every board.
- The image back under the 90 % line with every feature it has today,
  uncompressed and executed in place, in whichever layout decision 8 ends
  on.

One native language is no longer a goal by itself: since 2026-12-19 a port
is made for space or speed (0.1).

At v2026.12.6 (2026-12-18) two of these hold: the system UI is bytecode in
its own runtime (3.2 to 3.5), and the image is under the 90 % line, by
1,872 B ("Where the image is" under step 0). Two hold in part: a scene can be
one app, but it shares no package and the device keeps no bytecode (1.1, not
1.4 or 1.5); and a tap re-runs only the components that changed in an app
that asks for the tree (4.2 and 4.3, off by default), with nothing dropped
for it.
