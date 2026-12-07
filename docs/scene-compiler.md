# Scenes as compiled programs

A scene's diagram (the nodes and edges in scenes.json) runs as one
JavaScript program. The compiler writes it when the scene first starts;
QuickJS compiles it once; the scene then runs it. Nothing changed in
scenes.json or on either control plane: the program is made on the device,
from the same JSON, on every host (Linux, the ESP32, the wasm preview).

The compiler is JavaScript itself, `frameos/src/frameos/scene_compiler.js`
(since 2026-12-07; it was Nim, 24.8 KB of the ESP32's flash, and its
bytecode is 13.4 KB). `scene_compiler.nim` reads the edges (`sceneGraph`),
decides whether a scene needs a program at all (`singleApp`, below) and
hands the graph to it as JSON text (`compilerInput`: the nodes with what the
compiler reads of their data, the `next` edges, the inputs, the field
targets); `js_runtime/runtime.nim` `runSceneCompiler` runs it in a context of the
shared programs runtime that is there anyway (the spare nobody took, else
the glue), or makes the spare and keeps it for the scene to take: never a
context for the compile alone, which cost a context and a full GC per scene
start. Its bytecode is read for the call and let go after (the ESP32's image
carries it, `tools/prelude_bytecode.nim`; elsewhere it is compiled once per
process), and the answer is the program, the events listened for,
`wholeFrame` and the snippet table. On the SenseCAP a compile is about
0.1 s of a scene's start (docs/esp32-image-size.md "The scene compiler in
JavaScript"), against a few ms for the Nim one: the flash it saves is paid
there. The port wrote the same
program, byte for byte, for every repo and e2e scene with the debug profile
on and off (504 programs) before the Nim compiler was removed. A change to
what a program says is a change to `scene_compiler.js` alone.

What it replaced: `interpreter.runNode`, which walked the graph on every run
(a table lookup per node and per edge, a `visited` table allocated per call,
each node's cache configuration read out of its JSON on every pass) and
wrapped each code node in a JSON envelope, stringified in JavaScript and
parsed again in Nim, every call. All of the graph's shape is decided once
now; what is left at run time is a function per node calling the functions
of the nodes that feed it.

## The program

```js
"use strict";(__K)=>{const{console,__S,__C,__E}=__K;
const __F=((__K)=>{
function __c42(A){const items=A["items"];return((state,args,context)=>(
items.map(i => i.title)
))(__S,A,__C)}
return{__c42}})();
return __K.glue((N,Z)=>{const{__c42}=__F;
const{g,r,s,p,q,t,j,v,…,lo}=N,{T,JE,I,X,A,EI,…,NL}=Z;
function i7(){try{s(7,"image",g3())}catch(x){EI(0,7,"image",3,x)}}
function g3(){let h;h=g(3);return h}
function f7(V){const P=p(7);i7();q(7,P);r(7);;f8(V)}
…
return{ev(n){…},flow(i){…},data(i){…}}},[…where each snippet is…],[…their texts…])}
```

- **Two scopes.** The outer one is what the scene's own code sees: `state`,
  `args` and `context` (handed to every snippet), `console`, and the
  snippets as functions (`__c<id>` a code node, `__i<n>` an inline input,
  `__x<n>` a cache expression). The glue is an inner function; its natives
  have one-letter names a snippet cannot reach (a global `d` in a snippet is
  still a ReferenceError), and the snippets' own `__K` hides the kit.
- **A snippet stays between its parentheses.** The program holds each
  snippet as written, so text that closed them ran in the scope around it
  when the program loaded (and with a brace or two more, reached the kit).
  Before the program is evaluated, each snippet is compiled alone between
  square brackets (`snippetStaysInside`, `interpreter.nim`): one that
  compiles there closes every string, template and comment it opens, and
  the only bracket it could close is a `]`, which the program's `(` refuses.
  Every expression that parentheses take, brackets take too. A snippet of
  plain names and dots skips the check; one that fails it is a
  `interpreter:jsCompileError` like any syntax error, and nothing of the
  program runs.
- **The kit** (`ProgramKit` in `program_kit.nim`): what is the same in
  every program is not in it. `console`, the `state` and `context` proxies
  and the glue's helpers (the log lines of a snippet's error, a failed
  input, a defaulted argument, a cycle, a filtered event; `MAP`, which puts
  a location back into its snippet) are one function, evaluated once in
  each context programs run in (`js_runtime/runtime.nim`, `programKit`) and
  called with each program's natives; the program gets what it returns and
  hands its glue and its snippet table to `glue`. Parsing those 2.3 KB in
  every program was most of a small scene's first load (below). The ESP32
  image carries the kit as bytecode (`tools/prelude_bytecode.nim`, with the
  preludes); elsewhere the first context that needs it compiles it once and
  every context reads that bytecode.
- **Per node:** `g<id>()` returns the node's value; `f<id>(V)` runs it in a
  flow and calls the next node's (only for nodes a flow can reach); an app
  with inputs gets `i<id>()`, which sets its fields from their producers.
- **Three ways in:** `ev(event)` runs the event's listeners (the filters
  checked by the `m` native; when every listener filtered the event out, the
  program says so) and says how many ran; `flow(id)` is an app's `execNode`
  (logic/ifElse, render/split, data/newImage); `data(id)` is `getDataNode`.
- **Decided at compile time:** cycles of a node's own inputs (those nodes
  keep themselves in a set while they work, and a read of one already there
  throws "depends on itself"), producer chains deeper than 64 (refused,
  naming the node), cycles of `next` edges (logged as `interpreter:graph:cycle`
  where the flow comes round again), the render flow that is one node
  (`ExecutionContext.wholeFrame`), the events the scene listens for
  (`sceneListensTo`).
- **The edges are read once**, by `sceneGraph` (`scene_compiler.nim`), the
  one place an edge is classified: the first instance of a scene keeps its
  `SceneGraph` on the export, and the compiler, the image planner and the
  init's log of edges nothing reads all take it from there. It also writes
  each `field/<name>` edge's target into its node's config, where the apps
  and the program's `C<id>` read it. A new edge kind is a case there, never
  a second walk of the edges.

## A scene that is one app has no program

A `render` event running `render/image` whose image is one app's value, and
nothing else (`scene_compiler.singleApp`: no filter on the event, no cache,
not a program app, no inline input) is most scenes: 98 of the 163 samples,
and every scene written `"app": "<key>"` (`docs/scene-apps.md`). The
compiler writes no program for it (`CompiledScene.sceneApp` / `sceneImage`,
`listens` `render`, `wholeFrame`), and `interpreter.runSceneApp` does what
the program's render listener did, natively and with the same log lines:
`p`, the app's `g` into the image's `s` (`EI`'s log line and painted error
when it throws), `q`, `r`, and `LE`'s line when the run fails; with the debug
profile, the same two node lines. Such a scene compiles nothing at its
start and evaluates no kit in its context. An app's `execNode` /
`getDataNode` on it (none of the shape's apps calls them) gives it the
program its graph compiles to from then on (`asProgram`).
`test_scene_app.nim` renders every offline sample of the shape both ways,
pixel for pixel.

On a host the program around one app was ~45 µs of a 2.2 ms Calculator
render (x86, `-d:release`, the debug profile's lines); on the S3 the
perf-todo's split put "the scene program around the app node" at ~4 ms of a
16 ms render of a tree that did not change.

## Values

A node's value is the runtime's own `Value`, kept by the scene in
`scene.values`; the program passes its handle (index + 1, 0 for nothing). An
image, a spooled body, a colour or an integer goes from one app to the next
exactly as it did. Only a code node's arguments become JavaScript values
(`N.j`, `valueToJS`) and its result a `Value` again (`N.v`, `jsValueToValue`
with the type its first output declares), as they always did: no JSON on the
way. The handles live for the run: `scene.values` is emptied when the
outermost run of the program ends.

## The natives (`interpreter.nim`, `programOp`)

`g`/`r`/`s` get, run and set an app (the node cache, keyed by what `s` set,
is `g`'s; a key is 64 bits of the value, `cache_key.nim`, and none of the
value is kept); `p`/`q` offer and withdraw the image hints the planner decided
(decode target, bounds) and pay the background owed; `ei` paints a failed
producer's error into an image field; `t` reads a state node; `d` sends a
dispatch node's payload; `ss`/`sc` set a scene node's state and run it;
`cq`/`cs`/`ka` are a code node's cache; `j`/`v` convert, `zv` gives a type's
zero; `n0`/`n1` are the debug profile (compiled in when `frameConfig.debug`
is on, the program made again when it changes); `L` writes a log line.
Each takes node ids, strings and handles. The interpreter clock stops while
a native runs (an app may wait on the network); the run's wall-clock
deadline does not.

The log lines (an input that failed, a defaulted argument, a snippet's
error with its location put back into the snippet, a listener's error, a
filtered event, a cycle) are built by the program and handed to `L`, which
adds the scene's id: their text costs the program's memory, not the
firmware's flash.

A Nim exception a native throws crosses the program as a JavaScript error
carrying its message and stack; one no JavaScript caught leaves the program
as itself (a `JsAppError` stays one).

## Program apps

Seven built-in apps are no Nim app on a frame: the program runs them itself
(`ProgramApps` in `scene_compiler.nim` and `scene_compiler.js`; their `config.json` says
`"program": true`, which keeps them out of the registry `src/apps/apps.nim`
and so out of every image). They are `logic/ifElse`,
`logic/breakIfRendering`, `logic/nextSleepDuration`, `logic/setAsState`,
`data/log`, `data/parseJson` and `data/prettyJson`.

- **What they do is the kit's** (`AP` in `ProgramKit`, bytecode in the ESP32
  image). The compiler emits only a constant `C<id>` with the node's config
  (which holds the targets of its `field/<name>` edges: `sceneGraph`
  writes them in when it reads the edges), a wired input as a key of it
  (`C<id>[field]=j(handle)`), and a call: `AP(keyword, C<id>, run, name)`.
- **`AP` reads a field** with the generated loader's default and in its kind
  (`"true"`/`"yes"` a bool, `"7.5"` a number), whether it came from the
  config or an input: a `Value` of another kind is converted where the Nim
  app refused it. A cache keyed on inputs keys on the handle, as the code
  nodes do (`ka`, `cq`, `cs`).
- **The work** is the app's few lines of JavaScript (`JSON.parse`,
  `JSON.stringify`, `L` for a log line in the app's own shape, `P.flow` for
  an ifElse branch), and what JavaScript cannot do is a native: `sw` writes
  the state, `ns` sets the run's next sleep, `ir` asks whether the scene is
  rendering. Numbers in log lines read as JavaScript writes them (`5`, not
  `5.0`).
- No app instance (`appsByNodeId` has none) and no native call per run.
- They have no Nim module (compiled scenes, which imported them, were
  removed in 2026.12.0): only their `config.json` stays in `src/apps`, for
  the editor's catalog. `test_program_apps.nim` runs each program app and
  checks the compiler's list against the `config.json` flags.

A new one is an entry in `ProgramApps`, a case in `AP`, `"program": true` in
its `config.json`, and a test. Only an app whose work is a few lines of
JavaScript; per-app code in the compiler (a first version emitted each app's
lines from Nim) cost more flash than the apps it replaced.
The clock went the other way: `data/clock` is retired to JavaScript apps
(docs/retired-apps.md), since its std/times patterns would have needed a
translator in the kit.

## Where a program runs

A scene with code of its own (a code node, an inline input, a cache
expression, a JS app) is kept apart from every other scene
(`js_runtime/runtime.nim`, `ensureSceneJs`):

- **Where there is room** (a Pi, an ESP32 with more than 8 MB of PSRAM, an
  ordinary browser preview): in a QuickJS runtime of its own, with its own
  heap, its scene's heap budget (shared with its JS apps, as before) and its
  own garbage collector. A scene that runs out of memory, or whose runtime an
  out-of-memory abort drops, takes no other scene with it, which matters when
  several render together (a split, a layout, `<Scene>`s).
- **On an ESP32 with 8 MB of PSRAM or less** (and the preview simulating
  one): in a context of its own, a realm with its own globals and built-ins,
  in one runtime the programs share. What its code does to `globalThis` or
  `Array.prototype` no other scene sees, but the heap, the budget and an
  out-of-memory abort are shared: after one, every scene in the runtime sets
  itself up and evaluates its program again on its next run.

A scene without code (a scene of Nim apps, a split's wrapper) runs its
program, which the compiler wrote and nothing untrusted is in, in one context
of that shared runtime that all of them share, in both cases: it costs only
its program, and has no state to lose if that runtime is replaced. The
context the shared runtime is made with goes to whichever scene needs one
first, so an 8 MB board showing one scene with code pays for one runtime and
one context, as it did before; a context a scene had is never handed to
another.

Measured on a 64-bit host: a runtime with its first context is 155 KB, one
more context in it 40 KB, a program about 8 KB for two nodes and 1.7 KB a
node beyond. `deviceMemoryBytes` (utils/memory.nim) says which case a
device is: the PSRAM heap's size on an ESP32 (`fos_psram_total_bytes`), the
simulated ceiling in the preview, 0 (plenty) on a Pi.

A scene's runtime or context closes with the scene, and the garbage
collector runs right after, so the next scene gets the memory.
frame.json's `js` ceilings are applied to a live runtime in place.

## JS apps run in the scene's context

A scene's JS apps run in the context its program runs in, all of them
together (`app_runtime.ensureReady`): one QuickJS a scene, where each JS
app node used to build a runtime of its own (155 KB of PSRAM, plus the app
prelude and its start, on an ESP32; the bundled Weather scene had four).
The app prelude is evaluated once in the context, after the scene's, and
each app is two things in it:

- its modules, named `#<key>/app.ts` (`modulePrefix`), so two apps'
  `app.ts` and `./util` are different modules; error text has the prefix
  taken off (`appText`), so it still reads `app.ts:12:3`;
- an entry in the prelude's `__frameosApps` (`__frameosAddApp`): its module
  namespace, the `app` object its functions are called with, the handlers
  of its last UI (`jsx.nim` writes them there, not on a global).

The bridge knows which app is calling from the env of the call
(`withAppEnv`, which puts the caller's back: an app's `get()` can run a node
that is another app), never from the context.

What the apps no longer have is a realm each: `globalThis`, `Array.prototype`
and the timers' and `useFetch`'s tables are the scene's, shared with its
other apps and its code nodes; module scope stays the app's. An app's
interpreter going (the release after a render on a frame that sleeps, a
decode short of memory, an out-of-memory abort) is its scene's context
going, program included, and only while none of its apps is mid-call and
the program is not running; nothing is evicted app by app any more. A
module stays in the context until the context goes (QuickJS does not unload
one), so an app released alone (`releaseJsAppRuntime`) leaves only its
entry. A layout the frame stops wearing closes its context
(`interpreter.dropLayout`). An interpreted scene that is not one (the app
tests, a bare runtime in a test) still gives the app a QuickJS of its own.

## The first load

The program is parsed when a scene first starts (and again after its
runtime is dropped, or the debug profile switched). On a laptop, for the
49 programs of `repo/scenes/samples` (2026-11-14):

| | three-node layout | Weather (25 nodes) | Touch test (65) | all 49 |
|---|---:|---:|---:|---:|
| with the kit in every program | 120 µs | 281 µs | 744 µs | 8.9 ms |
| with the kit once per context | 31 µs | 158 µs | 549 µs | 3.8 ms |

The kit itself: 7 µs to read from its 3.5 KB of bytecode (93 µs to parse),
once per context. An ESP32-S3 parses about 550 times slower than the laptop
(the preludes' 102 ms for 6.4 KB on a SenseCAP Indicator), so a layout's
first load goes from about 65 ms to about 20 ms there. What is left is the
scene's own nodes (7–10 µs each on the laptop) and its snippets: a program
read from bytecode would be a tenth of that again, which a bytecode cache
of each program, or a plan the kit turns into closures, would give.

## What changed for a scene

- A code node that runs past the interpreter-time budget ends the run of
  the program it is in (QuickJS makes the interrupt uncatchable), logged as
  the listener's error. Before, that node alone was defaulted and the flow
  went on.
- An inline argument of a code node that throws gets its type's zero and is
  logged as `interpreter:codeArg:error:inlineCode`, as a producer that fails
  is; before, it was `null` and an `interpreter:jsError`.
- A syntax error in a code node or an inline input fails the scene when it
  starts, naming the node (`interpreter:jsCompileError`), as before: the
  snippet the error's line is in, or the one just before it (a snippet that
  leaves a bracket open fails on the line after it). One in a cache
  expression costs only that node its cache: the program is made again with
  the expression left out, and `interpreter:cacheExpression:error` on every
  run.
- Error locations name the snippet: `<frameos:code:42>:3:18`, line and column
  in the code as written.

## Next

- The planner (`planner.nim`) still decides in Nim at scene start (on the
  scene's `SceneGraph`, the edges into fields); it could decide in the
  compiler instead.
- Code node to code node, a value still goes through a Nim `Value` (with the
  type the producer declares): passing the JavaScript value along where the
  conversion is the identity would make a scene that hands big JSON between
  code nodes much faster (as it is, about as fast as before).
- The first load still parses the scene's own nodes (above): a bytecode
  cache of each program (in memory for a scene switched back to; on flash,
  authenticated, for a frame that sleeps between renders), or a plan of the
  nodes the kit turns into closures, would take that to a read.
