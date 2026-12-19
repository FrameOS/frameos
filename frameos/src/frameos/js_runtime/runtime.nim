# frameos/src/frameos/js_runtime/runtime.nim
# A scene's own QuickJS context (the one its app runs in: docs/scene-apps.md
# "Where the app runs"), its budgets, and the conversions between Nim values
# and JavaScript ones that the apps use.

import frameos/types
import frameos/values
import frameos/js_runtime/burrito
import frameos/js_runtime/jsx_native
import frameos/utils/json_depth
from frameos/utils/memory import deviceMemoryBytes
import lib/tz
import tables, json, strutils, locks
import pixie

# -------------------------
# Internal evaluation scope
# -------------------------

var tzName = ""
var sceneJsLock: Lock
# After an out-of-memory abort: the scenes whose app the abort jumped out of
# (noteSceneJsMidCall), for abandonMidCallSceneJs to drop their contexts.
var sceneJsStack: seq[InterpretedFrameScene] = @[]

proc noteSceneJsMidCall*(scene: InterpretedFrameScene) =
  ## After an out-of-memory abort: a JS app of `scene` was mid-call in the
  ## scene's context (app_runtime.abandonMidCallJsAppRuntimes), so that
  ## context goes (abandonMidCallSceneJs).
  if scene notin sceneJsStack:
    sceneJsStack.add(scene)

var sceneJsClosing*: proc(rt: ptr JSRuntime, ctx: ptr JSContext) {.nimcall, raises: [].}
  ## Set by app_runtime.nim: a scene's context is about to be freed or
  ## abandoned (`ctx`), or a whole runtime with every context in it (`ctx`
  ## nil), so the JS apps that ran there let go of what they held in it.
  ## Nim state only: nothing may run in the context any more.

proc closingSceneJs(rt: ptr JSRuntime, ctx: ptr JSContext) {.inline.} =
  if not sceneJsClosing.isNil:
    sceneJsClosing(rt, ctx)

# Where a scene's app runs. Every scene is kept apart from every other:
#
# * Where there is room (a Pi, a board with more than 8 MB of PSRAM, an
#   ordinary browser preview) in a QuickJS runtime of its own: its own heap,
#   its scene's heap budget, its own garbage collector. One scene that runs
#   out of memory, or whose runtime an out-of-memory abort drops, takes no
#   other scene with it. 155 KB on a 64-bit host.
# * On a board with 8 MB of PSRAM or less (and the preview simulating one) in
#   a context of its own, a realm with its own globals and built-ins, in one
#   runtime all of them share: what its code does to `globalThis` or
#   `Array.prototype` no other scene sees, but the heap, the budget and an
#   abort are shared. 40 KB.
#
# A scene with no app (it draws its background) asks for neither. The
# context the shared runtime is made with goes to whichever scene needs one
# first, so a frame showing one scene pays for one context.
# `sharedJsGeneration` moves when that runtime is replaced (an
# out-of-memory abort), and a scene in it whose `jsGeneration` is older sets
# itself up again.
const IsolatedRuntimeMinBytes = 8 * 1024 * 1024
  ## A device with more memory than this gives each scene with code a
  ## runtime of its own (an 8 MB board's PSRAM heap reports a little under).

proc isolatedSceneRuntimes*(): bool =
  let memory = deviceMemoryBytes()
  memory == 0 or memory > IsolatedRuntimeMinBytes

var sharedJs: QuickJS
  ## The runtime scenes share on a small board. Its `context` is the one it was made with, until
  ## a scene takes it (then nil).
var sharedJsReady = false
var sharedJsGeneration = 1
var sharedContexts = 0
  ## The contexts alive in the shared runtime.
const SharedBudgetId = "frameos:shared-scenes"
  ## The heap budget the scenes in the shared runtime share (a scene with a
  ## runtime of its own keeps its own budget).
# The system runtime (docs/system-apps.md): where the frame's own apps run,
# the scene switcher first. One QuickJS runtime for all of them, apart from
# every scene's: a scene that used up its JS heap, or whose runtime an
# out-of-memory abort dropped, leaves it whole, so the way out of that scene
# still opens. On an ESP32 its heap is an arena reserved at boot
# (fos_qjs_glue.c: no scene allocation can take its room); elsewhere a
# runtime with a ceiling of its own. Each system scene gets a context of its
# own in it (`sjSystem`), made when the scene first runs and freed with it.
var systemJs: QuickJS
var systemJsReady = false
var systemContexts = 0
  ## The contexts alive in the system runtime, its first included.
var systemJsGeneration = 1
  ## Moves when the system runtime is dropped (an out-of-memory abort out of
  ## a system app): a system scene whose `jsGeneration` is older sets up again.

const SystemJsHeapBytes* {.intdefine: "frameosSystemJsHeapBytes".} = 4 * 1024 * 1024
  ## The system runtime's ceiling where it is no arena (a Pi, the preview):
  ## the ESP32's arena is FOS_SYSTEM_HEAP_BYTES (fos_qjs_glue.h). A test
  ## build sets it lower to find what the system apps need. Room for a
  ## desktop's windows: there every scene's settings are a context of their
  ## own beside the frame page and the scene list, and where the apps are
  ## compiled from their source one holds some 400 KB.

initLock(sceneJsLock)

# (In the preludes' functions `var`, not `const` or `let`, where nothing tells
# them apart: QuickJS checks every use of those, 3 bytes for 1. At their top
# level never: there a `var` is a property of the global object.)
const sceneJsPrelude* = compactJs("""
const __frameosFragment = Symbol.for("frameos.fragment");
// quickts lowers every JSX site to a call with null or a fresh object literal
// for the attributes (quickts_jsx.h), so the props object is this element's
// own: no copy. 76 bytecodes and ~15 allocations an element with the copy,
// about half without (2026-11-07).
// A property of the global object, never a const: a global lexical binding
// is found before the global object's properties, so the factory in C
// (jsx_native.nim), which takes this one's place there, was never the one a
// scene's JSX called (found 2026-12-08).
globalThis.__frameosJsx = (type, props, ...children) => {
  var nextProps = props ?? {};
  if (children.length !== 0) {
    nextProps.children = children.length === 1 ? children[0] : children;
  }
  if (type === __frameosFragment) {
    return nextProps.children ?? null;
  }
  // A function component runs now: the tree an app returns is plain elements.
  return typeof type === "function" ? type(nextProps) : { type, props: nextProps };
};
globalThis.__frameosFragment = __frameosFragment;
// <Scene id="..." /> (docs/scene-layouts.md): a plain tag, read by name in
// js_runtime/jsx.nim, as <yield /> is.
globalThis.Scene = "Scene";
// memo(Component), as React's: called with props shallow-equal to its last
// call at the same place (its turn among this render's calls, or its key), it
// returns the element it made then, the same object, and the walker takes
// that element's nodes back without reading it (js_runtime/jsx.nim).
const __frameosSameProps = (a, b) => {
  var keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (var k of keys) if (!Object.is(a[k], b[k])) return false;
  return true;
};
// Two maps, swapped each render: what the last render used is what this one
// may take back, and a slot not used again (a keyed row that left the list)
// is gone with the swap. One map that only grew reached the interpreter's
// 4 MB heap cap after about a thousand renders of a list with changing keys
// (2026-11-07), on every host that keeps the interpreter between renders.
// The same two Map objects, cleared, not a new one a render: an animation
// renders thirty times a second.
// signal(v) (docs/jsx-ui.md "Signals"): a value a memo()'d component reads
// through .value subscribes that component's call (the C memo's record,
// js_runtime/jsx_native.nim); setting it marks those calls dirty. A handler
// that set signals and nothing else re-runs those components alone
// (__frameosPartial) and the walker splices their elements into the tree it
// read last (jsx.nim treeSplice), with no get(). Outside a memo()'d component
// a read subscribes nothing.
globalThis.__frameosDirty = [];
globalThis.signal = (v) => {
  var subs = new Set();
  return {
    get value() {
      var t = typeof __frameosSignal === "function" ? __frameosSignal(0) : null;
      if (t !== null && !subs.has(t)) { subs.add(t); __frameosSignal(1, t, subs); }
      return v;
    },
    set value(n) {
      if (Object.is(n, v)) return;
      v = n;
      for (var r of subs) if (__frameosSignal(2, r)) globalThis.__frameosDirty.push(r);
    },
    peek() { return v; },
  };
};
// The dirty calls again, alone: [the walker's number of the element each
// made last, its new element, ...], or null when one cannot be spliced.
globalThis.__frameosPartial = () => {
  var out = [], list = globalThis.__frameosDirty;
  globalThis.__frameosDirty = [];
  __frameosSignal(4);
  for (var r of list) {
    var pair = __frameosSignal(3, r);
    if (pair === undefined) continue;
    if (pair === null) return null;
    out.push(pair[0], pair[1]);
  }
  return out;
};
globalThis.memo = (component) => {
  var render = -1, turn = 0;
  var last = new Map(), used = new Map();
  return (props) => {
    if (render !== globalThis.__frameosRender) {
      render = globalThis.__frameosRender; turn = 0;
      var spare = last; last = used; used = spare; used.clear();
    }
    var slot = props.key !== undefined ? "k" + props.key : turn++;
    var before = last.get(slot);
    if (before !== undefined && __frameosSameProps(before[0], props)) { used.set(slot, before); return before[1]; }
    var element = component(props);
    if (element !== null && typeof element === "object" && !Array.isArray(element)) element.__frameosNode = 0;
    used.set(slot, [props, element]);
    return element;
  };
};
""")

# Code nodes and inline expressions are TypeScript with JSX, whatever the
# scene calls them; the bundled QuickJS (quickts) parses both directly, and
# the scene's program around them with them.
const snippetEvalFlags* = JS_EVAL_FLAG_TYPESCRIPT or JS_EVAL_FLAG_JSX

# Convert Nim JsonNode -> JSValue (objects/arrays included).
proc jsonToJS*(ctx: ptr JSContext, j: JsonNode): JSValue =
  if j.isNil: return jsNull(ctx)
  case j.kind
  of JNull: return jsNull(ctx)
  of JBool: return nimBoolToJS(ctx, j.getBool())
  of JInt:
    # getBiggestInt: getInt is 32 bits on an ESP32, and a millisecond
    # timestamp in a scene's state overflowed it on the way to JS.
    let v = j.getBiggestInt().int64
    if v >= low(int32).int64 and v <= high(int32).int64:
      return nimIntToJS(ctx, v.int32)
    else:
      return nimFloatToJS(ctx, v.float64) # QuickJS has no public int64 binding here
  of JFloat: return nimFloatToJS(ctx, j.getFloat())
  of JString: return nimStringToJS(ctx, j.getStr())
  of JObject:
    let obj = JS_NewObject(ctx)
    for k in j.keys:
      let child = jsonToJS(ctx, j[k]) # consumed by SetProperty
      discard JS_SetPropertyStr(ctx, obj, k.cstring, child)
    return obj
  of JArray:
    let arr = JS_NewArray(ctx)
    var idx: uint32 = 0
    for el in j.elems:
      let child = jsonToJS(ctx, el) # consumed by SetPropertyUint32
      discard JS_SetPropertyUint32(ctx, arr, idx, child)
      inc idx
    return arr

proc valueToJS*(ctx: ptr JSContext, v: Value): JSValue =
  case v.kind
  of fkString, fkText:
    return nimStringToJS(ctx, v.s)
  of fkSpool:
    # JS is opaque by design (docs/value-pipeline.md, non-goals): a spooled
    # body crossing into QuickJS has to become a real JS string, so it
    # materializes here. That is the tier floor doing its job, not a leak —
    # but it does mean routing a multi-MB feed through a code node costs what
    # it always did.
    return nimStringToJS(ctx, v.sp.materialize())
  of fkFloat:
    return nimFloatToJS(ctx, v.f)
  of fkInteger:
    if v.i >= low(int32).int64 and v.i <= high(int32).int64:
      return nimIntToJS(ctx, v.i.int32)
    return nimFloatToJS(ctx, v.i.float64)
  of fkBoolean:
    return nimBoolToJS(ctx, v.b)
  of fkColor:
    return nimStringToJS(ctx, v.col.toHtmlHex)
  of fkJson:
    return jsonToJS(ctx, v.j)
  of fkNode:
    return nimIntToJS(ctx, v.nId.int32)
  of fkScene:
    return nimStringToJS(ctx, v.sId.string)
  of fkImage, fkNone:
    return jsNull(ctx)

# -------------------------
# The zone scene code's time helpers answer in
# -------------------------

var jsCallTimeZone*: proc(ctx: ptr JSContext): string {.nimcall, raises: [].}
  ## Set by app_runtime.nim: the configured zone of the frame whose app is
  ## running in `ctx` right now, "" when no app is or its frame has none.

proc setJsTimeZone*(name: string) =
  ## Fallback zone for `format` when the JS call has no scene behind it (a
  ## bare context outside a render). Whenever a scene's app is running, its
  ## frameConfig.timeZone wins — see jsTimeZone.
  tzName = name.strip()

proc jsTimeZone*(ctx: ptr JSContext): string =
  ## The zone `format(ts, fmt)` renders in (graph/time.js, through
  ## js_graph.nim `zoneAt`): the frame's configured zone.
  ##
  ## frameConfig.timeZone is the one value every platform keeps current —
  ## frame.json (or /etc/localtime) on a Pi, the cloud/console zone pushed
  ## every render pass on an ESP32, the preview's zone in wasm. The previous
  ## fallback, detectSystemTimeZone(), reads /etc/localtime, which does not
  ## exist on an ESP32: every `format()` there rendered UTC no matter what
  ## zone the frame had, so a word clock in Brussels ran two hours behind
  ## while the Nim-side clock apps (which read frameConfig) were right.
  ## A zone there is no data for is UTC, so a name whose slice has not
  ## arrived yet degrades to what the old code did, never an error.
  if not jsCallTimeZone.isNil:
    let configured = jsCallTimeZone(ctx).strip()
    if configured.len > 0:
      return configured
  if tzName.len == 0:
    tzName = detectSystemTimeZone()
  tzName

proc stringifyJsValue*(ctx: ptr JSContext, val: JSValueConst,
    stringify: cstring = "__frameosStringify"): string =
  ## `stringify`: the scene's (undefined is null) or the JS apps' own
  ## `__frameosAppStringify` (undefined leaves the key out), which share a
  ## context now.
  let globalObj = JS_GetGlobalObject(ctx)
  defer: JS_FreeValue(ctx, globalObj)

  let stringifyFn = JS_GetPropertyStr(ctx, globalObj, stringify)
  defer: JS_FreeValue(ctx, stringifyFn)

  if JS_IsFunction(ctx, stringifyFn) != 0:
    var argv: array[1, JSValueConst]
    argv[0] = val
    let strVal = JS_Call(ctx, stringifyFn, globalObj, 1.cint, addr argv[0])
    defer: JS_FreeValue(ctx, strVal)
    if JS_IsException(strVal) == 0:
      return toNimString(ctx, strVal)

  let fallback = JS_JSONStringify(ctx, val, jsUndefined(ctx), jsUndefined(ctx))
  defer: JS_FreeValue(ctx, fallback)
  if JS_IsException(fallback) == 0:
    return toNimString(ctx, fallback)
  return "null"

const
  JsClassObject = 1'u32 ## QuickJS's JS_CLASS_OBJECT: `{}`, and an instance of a class of the app's
  JsClassArray = 2'u32  ## JS_CLASS_ARRAY
  PlainDepth = 32       ## as deep as strict_json reads

proc plainJson(ctx: ptr JSContext, v: JSValueConst, depth: int, inArray: bool, plain: var bool): JsonNode =
  ## `v` as JSON.stringify with the apps' replacer and a parse would make
  ## it; nil for a value it leaves out of an object (undefined, a function, a
  ## symbol). `plain` goes false on anything it would treat in a way of its
  ## own (a `toJSON`, a Date, a Map, a Proxy, a typed array, too deep).
  if jsIsString(v):
    return %toNimStringLen(ctx, v)
  if jsIsNumber(v):
    let f = toNimFloat(ctx, v)
    if f != f or f == Inf or f == NegInf:
      return newJNull()
    if f > -9.2e18 and f < 9.2e18 and f == f.int64.float:
      return newJInt(f.int64)
    return %f
  if jsIsBool(v):
    return %toNimBool(ctx, v)
  if jsIsNull(v):
    return newJNull()
  if jsIsBigInt(ctx, v):
    # The replacer's {__bigint: "..."}.
    return %*{"__bigint": toNimString(ctx, v)}
  if not jsIsObject(v) or JS_IsFunction(ctx, v) != 0:
    # undefined, a function, a symbol: null in an array, left out of an object.
    return if inArray: newJNull() else: nil
  if depth >= PlainDepth:
    plain = false
    return nil
  let kind = JS_GetClassID(v)
  if kind == JsClassArray:
    let lengthValue = JS_GetPropertyStr(ctx, v, "length")
    let length = toNimFloat(ctx, lengthValue).int
    JS_FreeValue(ctx, lengthValue)
    result = newJArray()
    for i in 0 ..< length:
      let item = JS_GetPropertyUint32(ctx, v, i.uint32)
      let node = plainJson(ctx, item, depth + 1, true, plain)
      JS_FreeValue(ctx, item)
      if not plain:
        return nil
      result.add node
    return
  if kind != JsClassObject:
    plain = false
    return nil
  let toJson = JS_GetPropertyStr(ctx, v, "toJSON")
  let own = jsIsUndefined(toJson)
  JS_FreeValue(ctx, toJson)
  var
    tab: ptr UncheckedArray[JSPropertyEnum]
    count: uint32
  if not own or JS_GetOwnPropertyNames(ctx, addr tab, addr count, v, (JS_GPN_STRING_MASK or JS_GPN_ENUM_ONLY).cint) != 0:
    if own:
      JS_FreeValue(ctx, JS_GetException(ctx))
    plain = false
    return nil
  result = newJObject()
  for i in 0 ..< count.int:
    let item = JS_GetProperty(ctx, v, tab[i].atom)
    let node = plainJson(ctx, item, depth + 1, false, plain)
    JS_FreeValue(ctx, item)
    if not plain:
      result = nil
      break
    if not node.isNil:
      let name = JS_AtomToString(ctx, tab[i].atom)
      result[toNimString(ctx, name)] = node
      JS_FreeValue(ctx, name)
  JS_FreePropertyEnum(ctx, tab, count)

proc jsValueToJson*(ctx: ptr JSContext, val: JSValueConst,
    stringify: cstring = "__frameosStringify"): JsonNode =
  if jsIsBigInt(ctx, val):
    try:
      return %*toNimInt64Ext(ctx, val)
    except CatchableError:
      return %*toNimString(ctx, val)
  if not jsIsObject(val):
    # A number, a string, a boolean, null or undefined: read as plainJson
    # reads them (undefined is null here).
    var plain = true
    return plainJson(ctx, val, 0, true, plain)

  let jsonText = stringifyJsValue(ctx, val, stringify)
  try:
    return parseJsonBounded(jsonText)
  except CatchableError:
    return %*jsonText

proc jsPlainToJson*(ctx: ptr JSContext, v: JSValueConst): JsonNode =
  ## A value an app hands the runtime (a call's options, a log line's
  ## arguments, a state value, what get() returned) read straight off its
  ## objects, as the JSX walker reads a tree (docs/greenfield.md step 2.2):
  ## what `JSON.stringify(v, replacer)` and a parse made, without the text.
  ## nil when `v` holds something stringify treats in a way of its own (a
  ## Date, a `toJSON`, a Map, a Proxy): the caller stringifies that one.
  var plain = true
  result = plainJson(ctx, v, 0, true, plain)
  if not plain:
    result = nil

proc jsExceptionDetails*(ctx: ptr JSContext): tuple[message: string, stack: string] =
  let exception = JS_GetException(ctx)
  defer: JS_FreeValue(ctx, exception)
  if jsIsObject(exception):
    let messageVal = JS_GetPropertyStr(ctx, exception, "message")
    defer: JS_FreeValue(ctx, messageVal)
    let stackVal = JS_GetPropertyStr(ctx, exception, "stack")
    defer: JS_FreeValue(ctx, stackVal)
    result.message = toNimString(ctx, messageVal)
    result.stack = toNimString(ctx, stackVal)
    if result.message.len == 0 and not jsIsString(stackVal):
      # QuickJS writes an error's words and its stack as strings once the
      # error is made, and its own "out of memory" has neither when the
      # limit was reached with no room left for a string (they come out of
      # 4 KB blocks): an InternalError nobody gave words, where one a script
      # throws has its stack. It read "JavaScript error".
      let nameVal = JS_GetPropertyStr(ctx, exception, "name")
      if toNimString(ctx, nameVal) == "InternalError":
        result.message = "out of memory"
        result.stack = result.message
      JS_FreeValue(ctx, nameVal)
  else:
    result.message = toNimString(ctx, exception)
    result.stack = result.message
  if result.message.len == 0:
    result.message = "JavaScript error"
  # An interrupted script reports a bare "InternalError: interrupted", which
  # tells nobody why the scene died. Name the real cause — and which of the
  # two clocks (interpreter time, or the run's wall-clock deadline) ran out.
  let trip = takeContextDeadlineTrip(ctx)
  if trip.budgetMs > 0:
    result.message = deadlineTripMessage(trip.budgetMs, trip.wallClock)
    result.stack = result.message
  else:
    # `out of memory` is the scene's shared ceiling, not the device's; say so.
    result.message = describeJsError(result.message)


proc callGlobalFunction*(ctx: ptr JSContext, fnName: string, args: openArray[JSValueConst] = []): JSValue =
  ## Every scene-authored function — code nodes, inline expressions and JS app
  ## init/get/run — enters the interpreter here, so this is where the
  ## execution-time budget gets armed. Callers read the exception normally; a
  ## budget overrun surfaces through jsExceptionDetails below.
  withContextDeadline(ctx):
    let globalObj = JS_GetGlobalObject(ctx)
    defer: JS_FreeValue(ctx, globalObj)
    let fn = JS_GetPropertyStr(ctx, globalObj, fnName.cstring)
    defer: JS_FreeValue(ctx, fn)
    if args.len == 0:
      result = JS_Call(ctx, fn, globalObj, 0.cint, nil)
    else:
      var argv = newSeq[JSValueConst](args.len)
      for i, arg in args:
        argv[i] = arg
      result = JS_Call(ctx, fn, globalObj, args.len.cint, addr argv[0])

# ---- per-scene heap budgets ------------------------------------------------
# One JsHeapBudget per scene id, shared by the scene's own context and by the
# runtime of every JS app node in it (app_runtime.ensureReady). QuickJS's
# memory limit is per runtime, so before this a scene with N JS nodes could
# hold N × 256 MB; now the N runtimes draw on one ceiling. Budgets are raw
# memory the allocator callbacks read on the C stack and are kept for the
# process lifetime — a few dozen 16-byte records at most — so a runtime that
# outlives a scene reload (evicted and rebuilt, or torn down late) never
# dereferences a freed budget.
var
  sceneHeapBudgets = initTable[string, ptr JsHeapBudget]()
  sceneHeapBudgetsLock: Lock

initLock(sceneHeapBudgetsLock)

proc sceneHeapBudgetFor*(sceneId: string, limitBytes: int): ptr JsHeapBudget =
  ## The scene's budget, created on first use; the limit follows the latest
  ## frame.json on every call so a config reload applies to new runtimes.
  {.gcsafe.}:
    withLock sceneHeapBudgetsLock:
      if sceneHeapBudgets.hasKey(sceneId):
        result = sceneHeapBudgets[sceneId]
      else:
        result = cast[ptr JsHeapBudget](alloc0(sizeof(JsHeapBudget)))
        sceneHeapBudgets[sceneId] = result
      result.limitBytes = max(0, limitBytes).csize_t

proc sceneHeapBudgetUsedBytes*(sceneId: string): int =
  ## Bytes the scene's runtimes currently hold, as the allocator accounts them.
  {.gcsafe.}:
    withLock sceneHeapBudgetsLock:
      if sceneHeapBudgets.hasKey(sceneId):
        return sceneHeapBudgets[sceneId].usedBytes.int
  0

proc sceneJsHeapLimitBytes*(frameConfig: FrameConfig): int =
  ## The scene-wide ceiling: frame.json's js.memoryLimitMb (0 = unlimited) or
  ## the build target's default.
  if frameConfig != nil and frameConfig.js != nil and frameConfig.js.memoryLimitMb >= 0:
    return frameConfig.js.memoryLimitMb * 1024 * 1024
  DefaultJsSceneHeapBytes

proc sceneJsConfig*(frameConfig: FrameConfig, sceneId: string = ""): QuickJSConfig =
  ## Per-frame overrides for the interpreter ceilings. Anything left at -1 (or
  ## absent from frame.json) keeps the build target's default. With a scene id
  ## the runtime also joins that scene's shared heap budget.
  result = defaultConfig()
  if frameConfig != nil and frameConfig.js != nil:
    if frameConfig.js.executionTimeoutMs >= 0:
      result.executionTimeoutMs = frameConfig.js.executionTimeoutMs
    if frameConfig.js.memoryLimitMb >= 0:
      # The per-runtime cap follows the scene ceiling on hosts that set one;
      # embedded keeps the glue's own per-runtime cap (config default 0).
      when not defined(frameosEmbedded):
        result.memoryLimitBytes = frameConfig.js.memoryLimitMb * 1024 * 1024
    if frameConfig.js.maxStackKb >= 0:
      result.maxStackSizeBytes = frameConfig.js.maxStackKb * 1024
  if sceneId.len > 0:
    let sceneLimit = sceneJsHeapLimitBytes(frameConfig)
    if sceneLimit > 0:
      result.heapBudget = sceneHeapBudgetFor(sceneId, sceneLimit)

# -------------------------
# Scene JS context
# -------------------------

proc sceneJsLive(scene: InterpretedFrameScene): bool {.inline.} =
  ## The scene's context is still there to free its values in.
  scene.jsReady and (scene.jsKind == sjRuntime or
    (if scene.jsKind == sjSystem: systemJsReady and scene.jsGeneration == systemJsGeneration
     else: sharedJsReady and scene.jsGeneration == sharedJsGeneration))


proc closeSceneJsLocked(scene: InterpretedFrameScene) =
  ## A scene lets go of where its app runs: its own runtime freed, or its
  ## context in the shared one. Caller holds sceneJsLock. Reversible: its
  ## app is evaluated again the next time it runs.
  if scene.sceneJsLive:
    closingSceneJs(scene.js.runtime, scene.js.context)
    if scene.jsKind == sjRuntime:
      scene.js.runPendingJobs()
      JS_RunGC(scene.js.runtime)
      scene.js.close()
    elif scene.jsKind == sjSystem:
      closeContext(scene.js)
      dec systemContexts
      JS_RunGC(systemJs.runtime)
    else:
      closeContext(scene.js)
      dec sharedContexts
      # What its app held, back now and not at some later
      # allocation's GC (on an ESP32 the next scene wants the memory).
      JS_RunGC(sharedJs.runtime)
  scene.js = QuickJS()
  scene.jsReady = false
  scene.jsKind = sjNone

# The scene context's prelude: the replacer the conversions stringify with,
# plus sceneJsPrelude. Loaded as bytecode from the firmware image when
# tools/prelude_bytecode.nim ran (evalScenePrelude).
const sceneContextJsPrelude* = compactJs("""
    "use strict";
    const __jsReplacer = (k, v) =>
      (typeof v === 'bigint') ? { __bigint: v.toString() }
      : (v === undefined ? null : v);
    globalThis.__frameosStringify = (v) => JSON.stringify(v, __jsReplacer);
    """ & sceneJsPrelude)


when defined(frameosPreludeBytecode):
  # The preludes as bytecode, written by tools/prelude_bytecode.nim for this
  # exact QuickJS (embedded/esp32/build_nim.sh runs it). A module from another
  # engine version or an older prelude is refused here, not on the device.
  import std/os
  import assets/prelude_bytecode
  import frameos/js_runtime/prelude_checksum
  const quickjsVersionInTree = staticRead(
    currentSourcePath().parentDir.parentDir.parentDir.parentDir / "quickjs" / "VERSION").strip()
  static:
    doAssert preludeBytecodeQuickjsVersion == quickjsVersionInTree,
      "src/assets/prelude_bytecode.nim was written for QuickJS " & preludeBytecodeQuickjsVersion &
      " and the tree has " & quickjsVersionInTree & ": rerun tools/prelude_bytecode.nim"
    doAssert scenePreludeSourceChecksum == preludeChecksum(sceneContextJsPrelude),
      "src/assets/prelude_bytecode.nim is stale (sceneContextJsPrelude changed): rerun tools/prelude_bytecode.nim"

proc evalScenePrelude(js: QuickJS) =
  ## The prelude into a fresh context: the bytecode built into the image when
  ## there is one (a load, not a compile), else the source. Not both: the
  ## source in the image as a fallback was 10 KB of the ESP32's flash for a
  ## load the checks above make sure of (an engine that refuses it raises).
  when defined(frameosPreludeBytecode):
    discard js.evalBytecode(scenePreludeBytecode.toOpenArrayByte(0, scenePreludeBytecode.high))
  else:
    discard js.eval(sceneContextJsPrelude)

proc js_free(ctx: ptr JSContext, p: pointer) {.importc: "js_free", header: "quickjs/quickjs.h".}

when defined(frameosPreludeBytecode):
  when defined(frameosEmbedded):
    proc fos_inflate_image(input: cstring, inLen: csize_t, output: cstring, outLen: csize_t): bool {.importc, cdecl.}
  else:
    import zippy

  proc imageInflated*(deflated: string, length: int): string =
    ## Bytecode the image holds deflated (tools/prelude_bytecode.nim: the
    ## graph interpreter's files, the system apps), whole, the `length` bytes
    ## it inflates to: the ROM's tinfl on an ESP32 (fos_inflate_image), zippy
    ## where a host runs a test as one. Flash holds the deflated bytes and
    ## nothing holds these once an interpreter has read them (QuickJS copies
    ## what it reads into its own heap). "" for what does not inflate.
    when defined(frameosEmbedded):
      result = newString(length)
      if length > 0 and not fos_inflate_image(deflated.cstring, deflated.len.csize_t, result.cstring,
          length.csize_t):
        result = ""
    else:
      try:
        result = uncompress(deflated, dfDeflate)
      except ZippyError:
        result = ""
      if result.len != length:
        result = ""

proc evalScriptBytecode*(ctx: ptr JSContext, bytecode: string): JSValue =
  ## A script's bytecode run in `ctx`: its value. The graph interpreter's files
  ## (js_graph.nim).
  if bytecode.len == 0: # one that did not inflate (imageInflated)
    raise newException(JSException, "A script of the runtime's did not inflate")
  let compiled = JS_ReadObject(ctx, cast[ptr uint8](unsafeAddr bytecode[0]), bytecode.len.csize_t,
    JS_READ_OBJ_BYTECODE.cint)
  if JS_IsException(compiled) == 0:
    result = JS_EvalFunction(ctx, compiled) # takes `compiled`
    if JS_IsException(result) == 0:
      return
  raise newException(JSException, "A script of the runtime's did not load: " & jsExceptionDetails(ctx).message)

when not defined(frameosPreludeBytecode):
  proc scriptBytecode*(ctx: ptr JSContext, source, name: string): string =
    ## A script compiled, for `evalScriptBytecode` in this and every later
    ## context. The firmware has its scripts as bytecode already.
    let compiled = JS_Eval(ctx, source.cstring, source.len.csize_t, name.cstring,
      (JS_EVAL_TYPE_GLOBAL or JS_EVAL_FLAG_COMPILE_ONLY).cint)
    if JS_IsException(compiled) != 0:
      raise newException(JSException, name & " did not compile: " & jsExceptionDetails(ctx).message)
    var size: csize_t
    let buf = JS_WriteObject(ctx, addr size, compiled, JS_WRITE_OBJ_BYTECODE.cint)
    JS_FreeValue(ctx, compiled)
    if buf.isNil:
      raise newException(JSException, name & " did not serialize")
    result = newString(size.int)
    copyMem(addr result[0], buf, size.int)
    js_free(ctx, buf)


proc setUpSceneContext*(js: var QuickJS) =
  ## What every scene's context has: the prelude, the JSX factory in C
  ## (jsx_native.nim). (The time helpers a scene's own code calls by name,
  ## `format`, `parseTs` and `now`, are the graph interpreter's: graph/time.js.)
  evalScenePrelude(js)
  discard js.installNativeJsx()

proc takeSharedContext(): QuickJS =
  ## A fresh context in the shared runtime: the one the runtime was made
  ## with while nobody has it (a frame showing one scene pays for one
  ## context, as before), else another. Never one a scene had: its globals
  ## are that scene's.
  if sharedJs.context != nil:
    result = sharedJs
    sharedJs.context = nil
    sharedJs.contextData = nil
  else:
    result = newContextIn(sharedJs)
    setUpSceneContext(result)
  inc sharedContexts

proc sharedContextsForTest*(): int = sharedContexts

proc systemContextsForTest*(): int = systemContexts

proc systemJsBytesForTest*(): int =
  ## What the system runtime holds now, as QuickJS counts it.
  if systemJsReady:
    var usage: JSMemoryUsage
    JS_ComputeMemoryUsage(systemJs.runtime, addr usage)
    result = usage.malloc_size.int

when defined(testing):
  var systemJsSpilledForTest* = false ## the arena ran over into the scenes' memory

proc systemJsSpilled*(): bool =
  ## Whether the system runtime holds memory a scene could use: what ran over
  ## its arena (fos_qjs_glue.c), or all it has on a board that reserved none.
  ## Without it, letting a system app's interpreter go frees nothing a
  ## picture can be made in.
  when defined(frameosEmbedded):
    type SystemHeapInfo {.importc: "fos_system_heap_info_t", header: "fos_qjs_glue.h".} = object
      spilled: csize_t
    proc fos_system_heap_info(info: ptr SystemHeapInfo): bool {.importc, header: "fos_qjs_glue.h".}
    var info: SystemHeapInfo
    not fos_system_heap_info(addr info) or info.spilled > 0
  elif defined(testing):
    systemJsSpilledForTest
  else:
    false

proc takeSystemContext(scene: InterpretedFrameScene): QuickJS =
  ## A context of its own in the system runtime, which is made with the first
  ## one asked for and stays for the life of the process.
  if not systemJsReady:
    var config = sceneJsConfig(scene.frameConfig)
    config.systemHeap = true
    config.heapBudget = nil
    when not defined(frameosEmbedded):
      config.memoryLimitBytes = SystemJsHeapBytes
    systemJs = newQuickJS(config)
    setUpSceneContext(systemJs)
    systemJsReady = true
    systemContexts = 0
  if systemJs.context != nil:
    result = systemJs
    systemJs.context = nil
    systemJs.contextData = nil
  else:
    result = newContextIn(systemJs)
    setUpSceneContext(result)
  inc systemContexts

proc ensureSceneJs*(scene: InterpretedFrameScene) =
  ## Where the scene's app runs (see above), set up on first use, its
  ## ceilings following frame.json's `js`.
  withLock sceneJsLock:
    if sharedJsReady:
      sharedJs.applyLimits(sceneJsConfig(scene.frameConfig, SharedBudgetId))
    if scene.sceneJsLive:
      if scene.jsKind == sjRuntime:
        scene.js.applyLimits(sceneJsConfig(scene.frameConfig, scene.id.string))
      return
    if scene.systemApp:
      scene.js = takeSystemContext(scene)
      scene.jsKind = sjSystem
      scene.jsGeneration = systemJsGeneration
    elif isolatedSceneRuntimes():
      scene.js = newQuickJS(sceneJsConfig(scene.frameConfig, scene.id.string))
      setUpSceneContext(scene.js)
      scene.jsKind = sjRuntime
    else:
      if not sharedJsReady:
        sharedJs = newQuickJS(sceneJsConfig(scene.frameConfig, SharedBudgetId))
        setUpSceneContext(sharedJs)
        sharedJsReady = true
        sharedContexts = 0
      scene.js = takeSharedContext()
      scene.jsKind = sjRealm
      scene.jsGeneration = sharedJsGeneration
    scene.jsReady = true

proc sceneJsLockFreeForTest*(): bool =
  result = tryAcquire(sceneJsLock)
  if result:
    release(sceneJsLock)

proc cleanupSceneJs*(scene: InterpretedFrameScene) =
  withLock sceneJsLock:
    closeSceneJsLocked(scene)

proc tryCleanupSceneJs*(scene: InterpretedFrameScene): bool =
  ## cleanupSceneJs for a release of memory, which can be asked for from
  ## inside a scene's set-up (the lock is not recursive): nothing then.
  ## Whether a context went.
  if not tryAcquire(sceneJsLock):
    return false
  try:
    result = scene.sceneJsLive
    closeSceneJsLocked(scene)
  finally:
    release(sceneJsLock)

proc abandonMidCallSceneJs*(): tuple[count, bytes: int] =
  ## After an out-of-memory abort (single_scene_host.recoverAbortedRun): drop
  ## where the apps the abort jumped out of were running, as
  ## app_runtime.abandonMidCallJsAppRuntimes does for JS apps, and let go of
  ## sceneJsLock should the abort have left it taken: tryAcquire fails on a
  ## lock this task holds (it is not recursive) and takes a free one, so
  ## either way it is held once here and released once. A scene with a
  ## runtime of its own loses only that; the shared runtime goes with every
  ## scene in it, each setting itself up again on its next run.
  discard tryAcquire(sceneJsLock)
  release(sceneJsLock)
  var shared = false
  var system = false
  for scene in sceneJsStack:
    if scene.isNil or not scene.sceneJsLive:
      continue
    if scene.jsKind == sjSystem:
      system = true
    elif scene.jsKind == sjRuntime:
      closingSceneJs(scene.js.runtime, scene.js.context)
      result.bytes += scene.js.abandon()
      inc result.count
    else:
      shared = true
    scene.js = QuickJS()
    scene.jsReady = false
    scene.jsKind = sjNone
  if shared and sharedJsReady:
    closingSceneJs(sharedJs.runtime, nil)
    result.bytes += sharedJs.abandon()
    inc result.count
    sharedJsReady = false
    sharedContexts = 0
    inc sharedJsGeneration
  if system and systemJsReady:
    # Every system scene's context goes with it, each set up again on its
    # next run. On an ESP32 its arena is whole again at once: all it held
    # was the runtime's (fos_system_heap_reset).
    closingSceneJs(systemJs.runtime, nil)
    result.bytes += systemJs.abandon()
    inc result.count
    when defined(frameosEmbedded):
      proc fos_system_heap_reset() {.importc, header: "fos_qjs_glue.h".}
      fos_system_heap_reset()
    systemJsReady = false
    systemContexts = 0
    inc systemJsGeneration
  sceneJsStack.setLen(0)
