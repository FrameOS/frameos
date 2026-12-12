# frameos/src/frameos/js_runtime/runtime.nim
# A scene's own QuickJS context (the one its compiled program runs in,
# scene_compiler.nim and interpreter.nim), its budgets, and the conversions
# between Nim values and JavaScript ones that the program and the JS apps use.

import frameos/types
import frameos/values
import frameos/js_runtime/source_map
import frameos/js_runtime/burrito
import frameos/js_runtime/jsx_native
import frameos/utils/json_depth
from frameos/utils/memory import deviceMemoryBytes
from frameos/scene_compiler import ProgramKit
import lib/tz
import tables, json, strutils, locks
import chrono, times
import pixie

# -------------------------
# Internal evaluation scope
# -------------------------

type
  LazySourceMap = object
    ## A line map that may not have been built yet.
    ##
    ## It exists only to rewrite line numbers in error messages, and most
    ## runs never throw, so the map is built on the first error that needs it
    ## and cached from then on.
    built: bool
    map: SourceLineMap
    provider: proc(): SourceLineMap {.closure, gcsafe, raises: [].}

var jsSourceMapsByCtx = initTable[ptr JSContext, Table[string, LazySourceMap]]()
var tzName = ""
var sceneJsLock: Lock
# Scenes whose program is running right now (the last is the innermost: a
# scene node runs its scene inside its parent's program). After an
# out-of-memory abort, what is still here is what the abort jumped out of
# (abandonMidCallSceneJs).
var sceneJsStack: seq[InterpretedFrameScene] = @[]

template onSceneJsStack*(scene: InterpretedFrameScene, body: untyped) =
  sceneJsStack.add(scene)
  try:
    body
  finally:
    if sceneJsStack.len > 0 and sceneJsStack[^1] == scene:
      discard sceneJsStack.pop()

proc sceneJsRunning*(scene: InterpretedFrameScene): bool =
  ## The scene's program is running (its context can not be closed now).
  scene in sceneJsStack

proc noteSceneJsMidCall*(scene: InterpretedFrameScene) =
  ## After an out-of-memory abort: a JS app of `scene` was mid-call in the
  ## scene's context (app_runtime.abandonMidCallJsAppRuntimes), so that
  ## context goes as a program's would (abandonMidCallSceneJs).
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

# Where a scene's program runs (scene_compiler.nim). A scene with code of its
# own (a code node, an inline input, a cache expression) is kept apart from
# every other scene:
#
# * Where there is room (a Pi, a board with more than 8 MB of PSRAM, an
#   ordinary browser preview) in a QuickJS runtime of its own: its own heap,
#   its scene's heap budget (shared with its JS apps), its own garbage
#   collector. One scene that runs out of memory, or whose runtime an
#   out-of-memory abort drops, takes no other scene with it. 155 KB on a
#   64-bit host.
# * On a board with 8 MB of PSRAM or less (and the preview simulating one) in
#   a context of its own, a realm with its own globals and built-ins, in the
#   runtime the programs share: what its code does to `globalThis` or
#   `Array.prototype` no other scene sees, but the heap, the budget and an
#   abort are shared. 40 KB.
#
# A scene's JS apps run in its context too, beside its program (one QuickJS
# a scene, not one an app node: 155 KB of PSRAM each, docs/scene-compiler.md),
# so a scene with JS apps counts as one with code.
#
# A scene without code runs its program, which the compiler wrote and nothing
# untrusted is in, in one context of the shared runtime that all of them
# share: a split's wrapper or a scene of Nim apps costs only its program, and
# has no state to lose when that runtime is replaced. The context the
# runtime is made with goes to whichever scene needs one first, so a frame
# showing one scene pays for one context. `programJsGeneration` moves when it is (an
# out-of-memory abort), and a scene in it whose `jsGeneration` is older sets
# itself up again.
const IsolatedRuntimeMinBytes = 8 * 1024 * 1024
  ## A device with more memory than this gives each scene with code a
  ## runtime of its own (an 8 MB board's PSRAM heap reports a little under).

proc isolatedSceneRuntimes*(): bool =
  let memory = deviceMemoryBytes()
  memory == 0 or memory > IsolatedRuntimeMinBytes

var programJs: QuickJS
  ## The programs' runtime. Its `context` is the one it was made with, until
  ## a scene takes it (then nil).
var programJsReady = false
var programJsGeneration = 1
var glueJs: QuickJS
var glueReady = false
  ## The context the scenes without code share, made when one first needs it.
var programContexts = 0
  ## The contexts alive in the programs' runtime.
var programKits: seq[tuple[runtime: ptr JSRuntime, context: ptr JSContext, kit: JSValue]]
  ## Each program context's kit (scene_compiler.ProgramKit evaluated there
  ## once, `programKit`): what every program evaluated in it is handed.
# The system runtime (docs/system-apps.md): where the frame's own apps run,
# the scene switcher first. One QuickJS runtime for all of them, apart from
# every scene's: a scene that used up its JS heap, or whose runtime an
# out-of-memory abort dropped, leaves it whole, so the way out of that scene
# still opens. On an ESP32 its heap is an arena reserved at boot
# (fos_system_heap.c: no scene allocation can take its room); elsewhere a
# runtime with a ceiling of its own. Each system scene gets a context of its
# own in it (`sjSystem`), made when the scene first runs and freed with it.
var systemJs: QuickJS
var systemJsReady = false
var systemContexts = 0
  ## The contexts alive in the system runtime, its first included.
var systemJsGeneration = 1
  ## Moves when the system runtime is dropped (an out-of-memory abort out of
  ## a system app): a system scene whose `jsGeneration` is older sets up again.

const SystemJsHeapBytes* {.intdefine: "frameosSystemJsHeapBytes".} = 1024 * 1024
  ## The system runtime's ceiling where it is no arena (a Pi, the preview):
  ## the ESP32's arena is FOS_SYSTEM_HEAP_BYTES (fos_qjs_glue.h). A test
  ## build sets it lower to find what the system apps need.

const ProgramsBudgetId = "frameos:scene-programs"
  ## The heap budget the programs share, the JS apps of a scene in a realm
  ## included (a scene with a runtime of its own keeps its own budget).
initLock(sceneJsLock)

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
  const nextProps = props ?? {};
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
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (!Object.is(a[k], b[k])) return false;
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
// read last (jsx.nim jsxSplice), with no get(). Outside a memo()'d component
// a read subscribes nothing.
globalThis.__frameosDirty = [];
globalThis.signal = (v) => {
  const subs = new Set();
  return {
    get value() {
      const t = typeof __frameosSignal === "function" ? __frameosSignal(0) : null;
      if (t !== null && !subs.has(t)) { subs.add(t); __frameosSignal(1, t, subs); }
      return v;
    },
    set value(n) {
      if (Object.is(n, v)) return;
      v = n;
      for (const r of subs) if (__frameosSignal(2, r)) globalThis.__frameosDirty.push(r);
    },
    peek() { return v; },
  };
};
// The dirty calls again, alone: [the walker's number of the element each
// made last, its new element, ...], or null when one cannot be spliced.
globalThis.__frameosPartial = () => {
  const out = [], list = globalThis.__frameosDirty;
  globalThis.__frameosDirty = [];
  __frameosSignal(4);
  for (const r of list) {
    const pair = __frameosSignal(3, r);
    if (pair === undefined) continue;
    if (pair === null) return null;
    out.push(pair[0], pair[1]);
  }
  return out;
};
globalThis.memo = (component) => {
  let render = -1, turn = 0;
  let last = new Map(), used = new Map();
  return (props) => {
    if (render !== globalThis.__frameosRender) {
      render = globalThis.__frameosRender; turn = 0;
      const spare = last; last = used; used = spare; used.clear();
    }
    const slot = props.key !== undefined ? "k" + props.key : turn++;
    const before = last.get(slot);
    if (before !== undefined && __frameosSameProps(before[0], props)) { used.set(slot, before); return before[1]; }
    const element = component(props);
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

proc registerJsSourceMap*(ctx: ptr JSContext, sourceMap: SourceLineMap) =
  if ctx == nil or sourceMap.generatedName.len == 0:
    return
  if not jsSourceMapsByCtx.hasKey(ctx):
    jsSourceMapsByCtx[ctx] = initTable[string, LazySourceMap]()
  jsSourceMapsByCtx[ctx][sourceMap.generatedName] =
    LazySourceMap(built: true, map: sourceMap)

proc registerJsSourceMapProvider*(ctx: ptr JSContext, generatedName: string,
    provider: proc(): SourceLineMap {.closure, gcsafe, raises: [].}) =
  ## Register a map that is only built if an error needs it. `provider` must
  ## stay valid for as long as the context does — in practice it closes over
  ## the runtime that holds the source and the generated code.
  if ctx == nil or generatedName.len == 0 or provider == nil:
    return
  if not jsSourceMapsByCtx.hasKey(ctx):
    jsSourceMapsByCtx[ctx] = initTable[string, LazySourceMap]()
  jsSourceMapsByCtx[ctx][generatedName] =
    LazySourceMap(built: false, provider: provider)

proc clearJsSourceMaps*(ctx: ptr JSContext) =
  if ctx != nil and jsSourceMapsByCtx.hasKey(ctx):
    jsSourceMapsByCtx.del(ctx)

proc mapJsErrorText*(ctx: ptr JSContext, text: string): string =
  result = text
  if ctx == nil or not jsSourceMapsByCtx.hasKey(ctx):
    return
  for _, entry in jsSourceMapsByCtx[ctx].mpairs:
    if not entry.built:
      # First error for this source: build the map now, once.
      if entry.provider != nil:
        entry.map = entry.provider()
      entry.built = true
    result = result.rewriteQuickJsLocations(entry.map)

proc mapJsErrorText*(text: string, sourceMap: SourceLineMap): string =
  text.rewriteQuickJsLocations(sourceMap)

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
  of fkImage, fkImageSpool, fkNone:
    return jsNull(ctx)

# -------------------------
# Chrono proxies exposed to JS
# -------------------------

proc jsChronoParseTs(ctx: ptr JSContext, fmt: JSValue, text: JSValue): JSValue {.nimcall.} =
  let fmtStr = toNimString(ctx, fmt)
  let txtStr = toNimString(ctx, text)
  try:
    let ts = chrono.parseTs(fmtStr, txtStr) # chrono timestamp
    return nimFloatToJS(ctx, ts.float64)
  except CatchableError as e:
    raise newException(ValueError, "parseTs failed: " & e.msg)

proc setJsTimeZone*(name: string) =
  ## Fallback zone for `format` when the JS call has no scene behind it (a
  ## bare context outside a render). Whenever a scene is evaluating, its
  ## frameConfig.timeZone wins — see jsTimeZone.
  tzName = name.strip()

proc jsTimeZone(ctx: ptr JSContext): string =
  ## The zone `format(ts, fmt)` renders in: the frame's configured zone.
  ##
  ## frameConfig.timeZone is the one value every platform keeps current —
  ## frame.json (or /etc/localtime) on a Pi, the cloud/console zone pushed
  ## every render pass on an ESP32, the preview's zone in wasm. The previous
  ## fallback, detectSystemTimeZone(), reads /etc/localtime, which does not
  ## exist on an ESP32: every `format()` there rendered UTC no matter what
  ## zone the frame had, so a word clock in Brussels ran two hours behind
  ## while the Nim-side clock apps (which read frameConfig) were right.
  ## Chrono treats a zone it has no data for as UTC, so a name whose slice
  ## has not arrived yet degrades to what the old code did, never an error.
  if sceneJsStack.len > 0 and sceneJsStack[^1].frameConfig != nil:
    let configured = sceneJsStack[^1].frameConfig.timeZone.strip()
    if configured.len > 0:
      return configured
  if tzName.len == 0:
    tzName = detectSystemTimeZone()
  tzName

proc jsChronoFormat(ctx: ptr JSContext, tsVal: JSValue, fmt: JSValue): JSValue {.nimcall.} =
  let ts = toNimFloat(ctx, tsVal).Timestamp
  let fmtStr = toNimString(ctx, fmt)
  let zone = jsTimeZone(ctx)
  try:
    let output = format(ts, fmtStr, tzName = zone)
    return nimStringToJS(ctx, output)
  except CatchableError as e:
    raise newException(ValueError, "format failed: " & e.msg)

proc jsChronoNow(ctx: ptr JSContext): JSValue {.nimcall.} =
  try:
    let ts = epochTime()
    return nimFloatToJS(ctx, ts)
  except CatchableError as e:
    raise newException(ValueError, "now failed: " & e.msg)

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

proc jsValueToValue*(ctx: ptr JSContext, val: JSValueConst, expectedType: string = ""): Value =
  if expectedType.len > 0:
    if jsIsUndefined(val) or jsIsNull(val):
      return valueFromJsonByType(newJNull(), expectedType)
    case expectedType
    of "float":
      if jsIsNumber(val):
        return VFloat(toNimFloat(ctx, val))
    of "integer":
      if jsIsNumber(val):
        return VInt(toNimFloat(ctx, val).int64)
    of "boolean":
      if jsIsBool(val):
        return VBool(toNimBool(ctx, val))
    of "string":
      if jsIsString(val):
        return VString(toNimString(ctx, val))
    of "text":
      if jsIsString(val):
        return VText(toNimString(ctx, val))
    of "json":
      return VJson(jsValueToJson(ctx, val))
    else:
      discard
    return valueFromJsonByType(jsValueToJson(ctx, val), expectedType)

  if jsIsUndefined(val):
    return Value(kind: fkNone)
  if jsIsNull(val):
    return Value(kind: fkJson, j: newJNull())
  if jsIsBool(val):
    return Value(kind: fkBoolean, b: toNimBool(ctx, val))
  if jsIsNumber(val):
    let f = toNimFloat(ctx, val)
    if f >= low(int64).float64 and f <= high(int64).float64:
      let i = f.int64
      if i.float64 == f:
        return Value(kind: fkInteger, i: i)
    return Value(kind: fkFloat, f: f)
  if jsIsBigInt(ctx, val):
    try:
      return Value(kind: fkInteger, i: toNimInt64Ext(ctx, val))
    except CatchableError:
      return Value(kind: fkString, s: toNimString(ctx, val))
  if jsIsString(val):
    return Value(kind: fkString, s: toNimString(ctx, val))

  return Value(kind: fkJson, j: jsValueToJson(ctx, val))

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

proc mappedJsExceptionDetails*(ctx: ptr JSContext): tuple[message: string, stack: string] =
  result = jsExceptionDetails(ctx)
  result.message = mapJsErrorText(ctx, result.message)
  result.stack = mapJsErrorText(ctx, result.stack)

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

proc programJsLive(scene: InterpretedFrameScene): bool {.inline.} =
  ## The scene's context is still there to free its values in.
  scene.jsReady and (scene.jsKind == sjRuntime or
    (if scene.jsKind == sjSystem: systemJsReady and scene.jsGeneration == systemJsGeneration
     else: programJsReady and scene.jsGeneration == programJsGeneration))

# A program's natives find their scene by a handle (interpreter's
# programNative): a small number survives the trip through JavaScript, where
# a number is a double and a 64-bit address is not exact. The table holds
# addresses, not references, so it keeps no scene alive, as the address it
# stands in for did not. A handle is its scene's while the scene's program is
# evaluated: taken when it is (programHandle), given back when it is dropped
# (dropProgram), so a program evaluated again (the debug profile switched, its
# context released for memory, a layout worn again) keeps one, and a scene that
# goes by any path leaves none behind. Programs are evaluated, run and dropped
# on the thread that renders: the table is that thread's.
var programScenes {.threadvar.}: seq[pointer]
var freeProgramHandles {.threadvar.}: seq[int32]

proc programHandle*(scene: InterpretedFrameScene): int32 =
  ## The scene's handle, taken on the first evaluation of its program.
  if scene.programHandle != 0:
    return scene.programHandle
  if freeProgramHandles.len > 0:
    result = freeProgramHandles.pop()
    programScenes[result.int - 1] = cast[pointer](scene)
  else:
    programScenes.add cast[pointer](scene)
    result = programScenes.len.int32
  scene.programHandle = result

proc programScene*(handle: int32): pointer =
  ## The scene a handle stands for, nil for none. Not a reference: the caller
  ## holds it as a cursor, for the length of a native call.
  if handle > 0 and handle.int <= programScenes.len:
    result = programScenes[handle.int - 1]

proc releaseProgramHandle(scene: InterpretedFrameScene) =
  let handle = scene.programHandle
  if handle == 0:
    return
  scene.programHandle = 0
  if handle.int <= programScenes.len and programScenes[handle.int - 1] == cast[pointer](scene):
    programScenes[handle.int - 1] = nil
    freeProgramHandles.add handle

proc liveProgramHandlesForTest*(): int =
  for scene in programScenes:
    if not scene.isNil:
      inc result

proc dropProgram*(scene: InterpretedFrameScene) =
  ## The program's ways in, given back (or forgotten, when the runtime they
  ## lived in is gone): the program is evaluated again on demand. Its handle
  ## goes with it: nothing calls a native of a program that is not there.
  if scene.programReady and scene.programJsLive:
    for entry in scene.programEntries:
      JS_FreeValue(scene.js.context, entry)
  scene.programReady = false
  reset(scene.programEntries)
  releaseProgramHandle(scene)

proc freeProgramKit(ctx: ptr JSContext) =
  ## A context's kit (`programKit`), given back before the context goes.
  for i in countdown(programKits.high, 0):
    if programKits[i].context == ctx:
      JS_FreeValue(ctx, programKits[i].kit)
      programKits.del(i)

proc forgetProgramKits(rt: ptr JSRuntime) =
  ## The kits of a runtime an out-of-memory abort dropped: forgotten, their
  ## memory went with it.
  for i in countdown(programKits.high, 0):
    if programKits[i].runtime == rt:
      programKits.del(i)

proc closeSceneJsLocked(scene: InterpretedFrameScene) =
  ## A scene lets go of where its program runs: its own runtime or context
  ## freed, the shared one left. Caller holds sceneJsLock. Reversible: its
  ## program is evaluated again the next time it runs.
  let live = scene.programJsLive
  dropProgram(scene)
  if live and scene.jsKind != sjShared:
    closingSceneJs(scene.js.runtime, scene.js.context)
    clearJsSourceMaps(scene.js.context)
    freeProgramKit(scene.js.context)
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
      dec programContexts
      # What its program and code held, back now and not at some later
      # allocation's GC (on an ESP32 the next scene wants the memory).
      JS_RunGC(programJs.runtime)
  scene.js = QuickJS()
  scene.jsReady = false
  scene.jsKind = sjShared

# The scene context's prelude: the replacer the conversions stringify with,
# plus sceneJsPrelude. `console`, `state`, `args` and `context` are the
# program's own (scene_compiler.ProgramKit, `programKit`). Loaded as bytecode
# from the firmware image when tools/prelude_bytecode.nim ran
# (evalScenePrelude), as is the kit.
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
    doAssert programKitSourceChecksum == preludeChecksum(ProgramKit),
      "src/assets/prelude_bytecode.nim is stale (scene_compiler.ProgramKit changed): rerun tools/prelude_bytecode.nim"
else:
  var programKitCompiled: string
    ## The kit as bytecode, compiled by the first context that needs one and
    ## read into each after: a read is about a tenth of a parse.

proc evalScenePrelude(js: QuickJS) =
  ## The prelude into a fresh context: the bytecode built into the image when
  ## there is one (a load, not a compile), else the source. Not both: the
  ## source in the image as a fallback was 10 KB of the ESP32's flash for a
  ## load the checks above make sure of (an engine that refuses it raises).
  when defined(frameosPreludeBytecode):
    discard js.evalBytecode(scenePreludeBytecode.toOpenArrayByte(0, scenePreludeBytecode.high))
  else:
    discard js.eval(sceneContextJsPrelude)

const ProgramKitFile = "<frameos:kit>"

proc js_free(ctx: ptr JSContext, p: pointer) {.importc: "js_free", header: "quickjs/quickjs.h".}

proc readProgramKit(ctx: ptr JSContext, bytecode: string): JSValue =
  ## The kit's bytecode run in `ctx`: the function every program there is
  ## called with.
  let compiled = JS_ReadObject(ctx, cast[ptr uint8](unsafeAddr bytecode[0]), bytecode.len.csize_t,
    JS_READ_OBJ_BYTECODE.cint)
  if JS_IsException(compiled) == 0:
    result = JS_EvalFunction(ctx, compiled) # takes `compiled`
    if JS_IsException(result) == 0:
      return
  raise newException(JSException, "The scene programs' kit did not load: " & jsExceptionDetails(ctx).message)

proc loadProgramKit(ctx: ptr JSContext): JSValue =
  ## The bytecode built into the image when there is one, else the source,
  ## compiled once in this process.
  when defined(frameosPreludeBytecode):
    readProgramKit(ctx, programKitBytecode)
  else:
    if programKitCompiled.len == 0:
      let compiled = JS_Eval(ctx, ProgramKit.cstring, ProgramKit.len.csize_t, ProgramKitFile,
        (JS_EVAL_TYPE_GLOBAL or JS_EVAL_FLAG_COMPILE_ONLY).cint)
      if JS_IsException(compiled) != 0:
        raise newException(JSException, "The scene programs' kit did not compile: " & jsExceptionDetails(ctx).message)
      var size: csize_t
      let buf = JS_WriteObject(ctx, addr size, compiled, JS_WRITE_OBJ_BYTECODE.cint)
      JS_FreeValue(ctx, compiled)
      if buf.isNil:
        raise newException(JSException, "The scene programs' kit did not serialize")
      var bytes = newString(size.int)
      copyMem(addr bytes[0], buf, size.int)
      js_free(ctx, buf)
      programKitCompiled = move bytes
    readProgramKit(ctx, programKitCompiled)

proc programKit*(js: QuickJS): JSValue =
  ## The kit (scene_compiler.ProgramKit) in the context a scene's program
  ## runs in, evaluated there the first time a program needs it: the
  ## program's helpers and the scope its snippets see, which every program
  ## used to carry and parse. Borrowed: it goes with the context.
  withLock sceneJsLock:
    for entry in programKits:
      if entry.context == js.context:
        return entry.kit
    result = loadProgramKit(js.context)
    programKits.add((js.runtime, js.context, result))

proc setUpSceneContext*(js: var QuickJS) =
  ## What every program's context has: the time helpers scene code calls by
  ## name, the prelude, the JSX factory in C (jsx_native.nim).
  js.registerFunction("parseTs", jsChronoParseTs)
  js.registerFunction("format", jsChronoFormat)
  js.registerFunction("now", jsChronoNow)
  evalScenePrelude(js)
  discard js.installNativeJsx()

proc takeProgramContext(): QuickJS =
  ## A fresh context in the programs' runtime: the one the runtime was made
  ## with while nobody has it (a frame showing one scene pays for one
  ## context, as before), else another. Never one a scene had: its globals
  ## are that scene's.
  if programJs.context != nil:
    result = programJs
    programJs.context = nil
    programJs.contextData = nil
  else:
    result = newContextIn(programJs)
    setUpSceneContext(result)
  inc programContexts

proc programContextsForTest*(): int = programContexts

proc systemContextsForTest*(): int = systemContexts

proc systemJsBytesForTest*(): int =
  ## What the system runtime holds now, as QuickJS counts it.
  if systemJsReady:
    var usage: JSMemoryUsage
    JS_ComputeMemoryUsage(systemJs.runtime, addr usage)
    result = usage.malloc_size.int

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
  ## Where the scene's program runs (see above), set up on first use, its
  ## ceilings following frame.json's `js`.
  withLock sceneJsLock:
    if programJsReady:
      programJs.applyLimits(sceneJsConfig(scene.frameConfig, ProgramsBudgetId))
    if scene.programJsLive:
      if scene.jsKind == sjRuntime:
        scene.js.applyLimits(sceneJsConfig(scene.frameConfig, scene.id.string))
      return
    # What it had was in a runtime that is gone.
    scene.programReady = false
    reset(scene.programEntries)
    let hasCode = scene.hasJsApps or (not scene.program.isNil and scene.program.snippets.len > 0)
    if scene.systemApp:
      scene.js = takeSystemContext(scene)
      scene.jsKind = sjSystem
      scene.jsGeneration = systemJsGeneration
    elif hasCode and isolatedSceneRuntimes():
      scene.js = newQuickJS(sceneJsConfig(scene.frameConfig, scene.id.string))
      setUpSceneContext(scene.js)
      scene.jsKind = sjRuntime
    else:
      if not programJsReady:
        programJs = newQuickJS(sceneJsConfig(scene.frameConfig, ProgramsBudgetId))
        setUpSceneContext(programJs)
        programJsReady = true
        glueReady = false
        programContexts = 0
      if hasCode:
        scene.js = takeProgramContext()
        scene.jsKind = sjRealm
      else:
        if not glueReady:
          glueJs = takeProgramContext()
          glueReady = true
        scene.js = glueJs
        scene.jsKind = sjShared
      scene.jsGeneration = programJsGeneration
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
    result = scene.programJsLive and scene.jsKind != sjShared
    closeSceneJsLocked(scene)
  finally:
    release(sceneJsLock)

proc abandonMidCallSceneJs*(): tuple[count, bytes: int] =
  ## After an out-of-memory abort (single_scene_host.recoverAbortedRun): drop
  ## where the programs the abort jumped out of were running, as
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
    if scene.isNil or not scene.programJsLive:
      continue
    if scene.jsKind == sjSystem:
      system = true
      clearJsSourceMaps(scene.js.context)
    elif scene.jsKind == sjRuntime:
      closingSceneJs(scene.js.runtime, scene.js.context)
      clearJsSourceMaps(scene.js.context)
      forgetProgramKits(scene.js.runtime)
      result.bytes += scene.js.abandon()
      inc result.count
    else:
      shared = true
      if scene.jsKind == sjRealm:
        clearJsSourceMaps(scene.js.context)
    scene.programReady = false # its values went with the runtime
    reset(scene.programEntries)
    scene.js = QuickJS()
    scene.jsReady = false
    scene.jsKind = sjShared
  if shared and programJsReady:
    closingSceneJs(programJs.runtime, nil)
    clearJsSourceMaps(programJs.context)
    if glueReady:
      clearJsSourceMaps(glueJs.context)
    forgetProgramKits(programJs.runtime)
    result.bytes += programJs.abandon()
    inc result.count
    programJsReady = false
    glueReady = false
    glueJs = QuickJS()
    programContexts = 0
    inc programJsGeneration
  if system and systemJsReady:
    # Every system scene's context goes with it, each set up again on its
    # next run. On an ESP32 its arena is whole again at once: all it held
    # was the runtime's (fos_system_heap_reset).
    closingSceneJs(systemJs.runtime, nil)
    forgetProgramKits(systemJs.runtime)
    result.bytes += systemJs.abandon()
    inc result.count
    when defined(frameosEmbedded):
      proc fos_system_heap_reset() {.importc, header: "fos_qjs_glue.h".}
      fos_system_heap_reset()
    systemJsReady = false
    systemContexts = 0
    inc systemJsGeneration
  sceneJsStack.setLen(0)
