# FrameOS notice!
# This file is copied from https://github.com/tapsterbot/burrito/blob/main/src/burrito/qjs.nim
# Burrito is not a nimble package, and the packaged build path was more trouble than it was worth here.
# I'm happy to work with upstream and change it to a dependency in the future, but I inlined it now to move fast.
# Thanks for all the hard work!
#
## Burrito - QuickJS Nim Wrapper
##
## A wrapper for the QuickJS JavaScript engine.
## This module provides comprehensive functionality to create JS contexts,
## evaluate JavaScript code, and expose Nim functions to JavaScript.
##
## **Example: Basic Usage**
## ```nim
## import frameos/js_runtime/burrito
##
## # Create a QuickJS instance
## var js = newQuickJS()
##
## # Evaluate JavaScript expressions
## echo js.eval("2 + 3")                    # Output: 5
## echo js.eval("'Hello ' + 'World!'")      # Output: Hello World!
##
## # Expose Nim functions to JavaScript
## proc greet(ctx: ptr JSContext, name: JSValue): JSValue =
##   let nameStr = toNimString(ctx, name)
##   result = nimStringToJS(ctx, "Hello from Nim, " & nameStr & "!")
##
## js.registerFunction("greet", greet)
## echo js.eval("greet('Burrito')")        # Output: Hello from Nim, Burrito!
## js.close()
## ```
##
## **Example: Embedded REPL**
## ```nim
## import frameos/js_runtime/burrito
##
## # Create QuickJS with full standard library support
## var js = newQuickJS(configWithBothLibs())
##
## # Add custom functions accessible in the REPL
## proc getCurrentTime(ctx: ptr JSContext): JSValue =
##   nimStringToJS(ctx, now().format("yyyy-MM-dd HH:mm:ss"))
##
## js.registerFunction("getCurrentTime", getCurrentTime)
##
## # Load and start the REPL
## let replCode = readFile("quickjs/repl.js")
## discard js.evalModule(replCode, "<repl>")
## js.runPendingJobs()
## js.processStdLoop()  # Interactive REPL runs here
## js.close()
## ```
##
## **Example: Bytecode Compilation**
## ```nim
## import frameos/js_runtime/burrito
##
## var js = newQuickJS()
##
## # Add a simple function
## proc multiply(ctx: ptr JSContext, a: JSValue, b: JSValue): JSValue =
##   let numA = toNimFloat(ctx, a)
##   let numB = toNimFloat(ctx, b)
##   result = nimFloatToJS(ctx, numA * numB)
##
## js.registerFunction("multiply", multiply)
##
## # Compile JavaScript to bytecode
## let code = "multiply(5, 6);"
## let bytecode = js.compileToBytecode(code)
##
## # Execute bytecode (faster, no compilation needed) - works with any bytecode!
## let result = js.evalBytecode(bytecode)
##
## # For REPL: Use pre-compiled bytecode (run: nimble compile_repl_bytecode)
## import ../build/src/repl_bytecode
## discard js.evalBytecodeModule(qjsc_replBytecode)
## js.close()
## ```
##

import frameos/utils/failing
import std/[tables, macros, json, strutils, os, monotimes, times]
import frameos/js_runtime/run_budget
import frameos/defect_guard

# quickjs-libc (the std and os modules, the POSIX event loop, qjsc bytecode
# evaluation) is linked and bound on Linux hosts only: FreeRTOS and the wasm
# bundle have none, and -d:frameosQuickjsNoLibc builds a host tool against a
# library without it (tools/prelude_bytecode.nim).
const quickjsLibc = not defined(frameosEmbedded) and not defined(frameosWasm) and not defined(frameosQuickjsNoLibc)

when defined(frameosEmbedded):
  # The ESP-IDF build compiles QuickJS as the frameos_quickjs component and
  # provides the include path for quickjs/quickjs.h; Nim only emits C here, so
  # no passL/passC. quickjs-libc (std/os modules, POSIX handlers) is not
  # available on FreeRTOS and is compiled out below.
  discard
elif defined(frameosWasm):
  # The wasm bundle links a QuickJS static library compiled with emcc by
  # tools/build_wasm.sh. quickjs-libc (std/os modules, POSIX handlers) is
  # compiled out, matching the embedded surface — scenes get their API from
  # the Nim js_runtime bridge.
  {.passC: "-I.".}
  {.passL: "build/wasm/quickjs/libquickjs.a".}
else:
  # The static library to link; -d:frameosQuickjsLib=path names another build
  # of the same sources (tools/prelude_bytecode.nim links one compiled on the
  # spot, without quickjs-libc, when the prebuilt one does not match the
  # build host's libc).
  const quickjsPath {.strdefine: "frameosQuickjsLib".} = "quickjs/libquickjs.a"

  {.passC: "-I.".} # Add current directory to include path for local headers
  {.passL: quickjsPath.}
  {.passL: "-lm".}

  # Link QuickJS standard library (contains std and os modules)
  when fileExists("quickjs/libquickjs.libc.a"):
    {.passL: "quickjs/libquickjs.libc.a".}
  else:
    # If separate libc library doesn't exist, the std/os modules
    # should be included in the main libquickjs.a
    discard

type
  JSRuntime* {.importc: "struct JSRuntime", header: "quickjs/quickjs.h".} = object
  JSContext* {.importc: "struct JSContext", header: "quickjs/quickjs.h".} = object
  JSModuleDef* {.importc: "struct JSModuleDef", header: "quickjs/quickjs.h".} = object
  JSMallocState* {.importc: "JSMallocState", header: "quickjs/quickjs.h", bycopy.} = object
    malloc_count*: csize_t
    malloc_size*: csize_t
    malloc_limit*: csize_t
    opaque*: pointer
  JSMemoryUsage* {.importc: "JSMemoryUsage", header: "quickjs/quickjs.h", bycopy.} = object
    ## Only the fields FrameOS reads; the C struct has many more.
    malloc_size*: int64
    obj_count*, shape_count*, js_func_count*: int64
  ## `const void *` as C spells it: the usable-size callback's parameter type
  ## in JSMallocFunctions, which clang refuses to take a plain `void *` for.
  ConstPointer* {.importc: "const void *", nodecl.} = distinct pointer
  JSMallocFunctions* {.importc: "JSMallocFunctions", header: "quickjs/quickjs.h", bycopy.} = object
    js_malloc*: proc(s: ptr JSMallocState, size: csize_t): pointer {.cdecl.}
    js_free*: proc(s: ptr JSMallocState, p: pointer) {.cdecl.}
    js_realloc*: proc(s: ptr JSMallocState, p: pointer, size: csize_t): pointer {.cdecl.}
    js_malloc_usable_size*: proc(p: ConstPointer): csize_t {.cdecl.}
  JSAtom* = uint32
  JSClassID* = uint32
  JSPropertyEnum* {.importc: "JSPropertyEnum", header: "quickjs/quickjs.h", bycopy.} = object
    is_enumerable*: cint
    atom*: JSAtom

  # Pointer types for runtime and context
  JSRuntimePtr* = ptr JSRuntime
  JSContextPtr* = ptr JSContext

  # Import JSValue as opaque struct from C
  JSValue* {.importc, header: "quickjs/quickjs.h".} = object
  JSValueConst* = JSValue

  # Function pointer type for JavaScript C functions
  JSCFunction* = proc(ctx: ptr JSContext, thisVal: JSValueConst, argc: cint, argv: ptr JSValueConst): JSValue {.cdecl.}
  JSCFunctionMagic* = proc(ctx: ptr JSContext, thisVal: JSValueConst, argc: cint, argv: ptr JSValueConst,
      magic: cint): JSValue {.cdecl.}
  JSCFunctionData* = proc(ctx: ptr JSContext, thisVal: JSValueConst, argc: cint, argv: ptr JSValueConst, magic: cint,
      data: ptr JSValue): JSValue {.cdecl.}

  # Called by the interpreter loop every JS_INTERRUPT_COUNTER_INIT bytecode
  # steps. A non-zero return unwinds the running script with an InternalError.
  JSInterruptHandler* = proc(rt: ptr JSRuntime, opaque: pointer): cint {.cdecl.}

# Standard library module bindings from quickjs-libc.h (not built on embedded/wasm)
when quickjsLibc:
  {.push importc, header: "quickjs/quickjs-libc.h".}

  proc js_init_module_std*(ctx: ptr JSContext, module_name: cstring): ptr JSModuleDef
  proc js_init_module_os*(ctx: ptr JSContext, module_name: cstring): ptr JSModuleDef
  proc js_std_add_helpers*(ctx: ptr JSContext, argc: cint, argv: ptr cstring)
  proc js_std_init_handlers*(rt: ptr JSRuntime)
  proc js_std_free_handlers*(rt: ptr JSRuntime)
  proc js_std_await*(ctx: ptr JSContext, val: JSValue): JSValue
  proc js_std_loop*(ctx: ptr JSContext)
  proc js_module_loader*(ctx: ptr JSContext, module_name: cstring, opaque: pointer,
      attributes: JSValueConst): ptr JSModuleDef {.cdecl.}
  proc js_module_check_attributes*(ctx: ptr JSContext, opaque: pointer,
      attributes: JSValueConst): cint {.cdecl.}

  {.pop.}

# Core QuickJS API bindings
{.push importc, header: "quickjs/quickjs.h".}

proc JS_NewRuntime*(): ptr JSRuntime
proc JS_NewRuntime2*(mf: ptr JSMallocFunctions, opaque: pointer): ptr JSRuntime
proc JS_FreeRuntime*(rt: ptr JSRuntime)
proc JS_NewContext*(rt: ptr JSRuntime): ptr JSContext
proc JS_GetRuntime*(ctx: ptr JSContext): ptr JSRuntime
proc JS_FreeContext*(ctx: ptr JSContext)

# Value operations
proc JS_NewInt32*(ctx: ptr JSContext, val: int32): JSValue
proc JS_NewFloat64*(ctx: ptr JSContext, val: float64): JSValue
proc JS_NewStringLen*(ctx: ptr JSContext, str: cstring, len: csize_t): JSValue
proc JS_NewBool*(ctx: ptr JSContext, val: cint): JSValue
proc JS_NewObject*(ctx: ptr JSContext): JSValue

# Getting values from JSValue
proc JS_ToInt32*(ctx: ptr JSContext, pres: ptr int32, val: JSValueConst): cint
proc JS_ToFloat64*(ctx: ptr JSContext, pres: ptr float64, val: JSValueConst): cint
proc JS_ToInt64Ext*(ctx: ptr JSContext, pres: ptr int64, val: JSValueConst): cint
proc JS_ToCString*(ctx: ptr JSContext, val: JSValueConst): cstring
proc JS_ToCStringLen2*(ctx: ptr JSContext, plen: ptr csize_t, val: JSValueConst, cesu8: cint): cstring
proc JS_FreeCString*(ctx: ptr JSContext, str: cstring)
proc JS_ToBool*(ctx: ptr JSContext, val: JSValueConst): cint

# Function and property operations
proc JS_NewCFunction*(ctx: ptr JSContext, `func`: JSCFunction, name: cstring, length: cint): JSValue
proc JS_NewCFunction2*(ctx: ptr JSContext, `func`: JSCFunction, name: cstring, length: cint, cproto: cint,
    magic: cint): JSValue
proc JS_NewCFunctionMagic*(ctx: ptr JSContext, `func`: JSCFunctionMagic, name: cstring, length: cint, cproto: cint,
    magic: cint): JSValue
proc JS_NewCFunctionData*(ctx: ptr JSContext, `func`: JSCFunctionData, length: cint, magic: cint, dataLen: cint,
    data: ptr JSValue): JSValue
proc JS_DefinePropertyValueStr*(ctx: ptr JSContext, thisObj: JSValueConst, prop: cstring, val: JSValue,
    flags: cint): cint
proc JS_DefinePropertyValue*(ctx: ptr JSContext, thisObj: JSValueConst, prop: JSAtom, val: JSValue, flags: cint): cint
proc JS_DefinePropertyGetSet*(ctx: ptr JSContext, thisObj: JSValueConst, prop: JSAtom, getter, setter: JSValue,
    flags: cint): cint
proc JS_PreventExtensions*(ctx: ptr JSContext, obj: JSValueConst): cint

# Context opaque data operations
proc JS_SetContextOpaque*(ctx: ptr JSContext, opaque: pointer)
proc JS_GetContextOpaque*(ctx: ptr JSContext): pointer

# Evaluation
proc JS_Eval*(ctx: ptr JSContext, input: cstring, inputLen: csize_t, filename: cstring, evalFlags: cint): JSValue
proc JS_EvalFunction*(ctx: ptr JSContext, fun_obj: JSValue): JSValue

# Memory management
proc JS_FreeValue*(ctx: ptr JSContext, v: JSValue)
proc JS_DupValue*(ctx: ptr JSContext, v: JSValueConst): JSValue

# Exception handling
proc JS_IsException*(v: JSValueConst): cint
proc JS_GetException*(ctx: ptr JSContext): JSValue
proc JS_HasException*(ctx: ptr JSContext): cint
proc JS_Throw*(ctx: ptr JSContext, obj: JSValueConst): JSValue
proc JS_ThrowTypeError*(ctx: ptr JSContext, fmt: cstring): JSValue {.varargs.}
proc JS_ThrowReferenceError*(ctx: ptr JSContext, fmt: cstring): JSValue {.varargs.}
proc JS_ThrowRangeError*(ctx: ptr JSContext, fmt: cstring): JSValue {.varargs.}
proc JS_ThrowInternalError*(ctx: ptr JSContext, fmt: cstring): JSValue {.varargs.}
proc JS_SetUncatchableException*(ctx: ptr JSContext, flag: cint)
proc JS_ThrowSyntaxError*(ctx: ptr JSContext, fmt: cstring): JSValue {.varargs.}

# Global object
proc JS_GetGlobalObject*(ctx: ptr JSContext): JSValue

# Type checking functions - removed since inline functions are problematic

# Object and property manipulation
proc JS_GetProperty*(ctx: ptr JSContext, thisObj: JSValueConst, prop: JSAtom): JSValue
proc JS_GetPropertyStr*(ctx: ptr JSContext, thisObj: JSValueConst, prop: cstring): JSValue
proc JS_GetPropertyUint32*(ctx: ptr JSContext, thisObj: JSValueConst, idx: uint32): JSValue
proc JS_SetProperty*(ctx: ptr JSContext, thisObj: JSValueConst, prop: JSAtom, val: JSValue): cint
proc JS_SetPropertyStr*(ctx: ptr JSContext, thisObj: JSValueConst, prop: cstring, val: JSValue): cint
proc JS_SetPropertyUint32*(ctx: ptr JSContext, thisObj: JSValueConst, idx: uint32, val: JSValue): cint
proc JS_HasProperty*(ctx: ptr JSContext, thisObj: JSValueConst, prop: JSAtom): cint
proc JS_DeleteProperty*(ctx: ptr JSContext, thisObj: JSValueConst, prop: JSAtom, flags: cint): cint

# Array functions
proc JS_NewArray*(ctx: ptr JSContext): JSValue
proc JS_IsArray*(ctx: ptr JSContext, val: JSValueConst): cint
proc JS_GetClassID*(v: JSValueConst): uint32
proc JS_NewTypedArray*(ctx: ptr JSContext, argc: cint, argv: ptr JSValueConst, arrayType: cint): JSValue
proc JS_GetArrayBuffer*(ctx: ptr JSContext, psize: ptr csize_t, obj: JSValueConst): ptr UncheckedArray[uint8]
proc JS_NewArrayBufferCopy*(ctx: ptr JSContext, buf: cstring, len: csize_t): JSValue
proc JS_GetTypedArrayBuffer*(ctx: ptr JSContext, obj: JSValueConst, pbyteOffset: ptr csize_t,
    pbyteLength: ptr csize_t, pbytesPerElement: ptr csize_t): JSValue
proc JS_IsFunction*(ctx: ptr JSContext, val: JSValueConst): cint
proc JS_Call*(ctx: ptr JSContext, funcObj: JSValueConst, thisObj: JSValueConst, argc: cint,
    argv: ptr JSValueConst): JSValue
proc JS_JSONStringify*(ctx: ptr JSContext, obj: JSValueConst, replacer: JSValueConst,
    space0: JSValueConst): JSValue

# Atom functions (for property names)
proc JS_NewAtom*(ctx: ptr JSContext, str: cstring): JSAtom
proc JS_NewAtomLen*(ctx: ptr JSContext, str: cstring, len: csize_t): JSAtom
proc JS_FreeAtom*(ctx: ptr JSContext, atom: JSAtom)
proc JS_AtomToString*(ctx: ptr JSContext, atom: JSAtom): JSValue
proc JS_GetOwnPropertyNames*(ctx: ptr JSContext, ptab: ptr ptr UncheckedArray[JSPropertyEnum],
    plen: ptr uint32, obj: JSValueConst, flags: cint): cint
proc JS_FreePropertyEnum*(ctx: ptr JSContext, tab: ptr UncheckedArray[JSPropertyEnum], len: uint32)

# Module loading
# `module_loader` is a `JSModuleLoaderFunc *` (const char * module name); Nim's
# cstring is char *, so the callback is passed as an untyped pointer.
proc JS_SetModuleLoaderFunc*(rt: ptr JSRuntime, module_normalize: pointer, module_loader: pointer, opaque: pointer)
proc JS_SetModuleLoaderFunc2*(rt: ptr JSRuntime, module_normalize: pointer, module_loader: proc(ctx: ptr JSContext,
    moduleName: cstring, opaque: pointer, attributes: JSValueConst): ptr JSModuleDef {.cdecl.},
    module_check_attrs: proc(ctx: ptr JSContext, opaque: pointer, attributes: JSValueConst): cint {.cdecl.},
    opaque: pointer)
# Promise-related functions
proc JS_PromiseState*(ctx: ptr JSContext, promise: JSValueConst): cint
proc JS_PromiseResult*(ctx: ptr JSContext, promise: JSValueConst): JSValue

# Module-related functions
proc JS_DetectModule*(input: cstring, inputLen: csize_t): cint
proc JS_GetModuleNamespace*(ctx: ptr JSContext, m: ptr JSModuleDef): JSValue
# Synthetic ("C") modules: a module whose exports are set from native code,
# e.g. a JSON file exposed as `export default <parsed value>`.
proc JS_NewCModule*(ctx: ptr JSContext, name: cstring,
    initFunc: proc(ctx: ptr JSContext, m: ptr JSModuleDef): cint {.cdecl.}): ptr JSModuleDef
proc JS_AddModuleExport*(ctx: ptr JSContext, m: ptr JSModuleDef, name: cstring): cint
proc JS_SetModuleExport*(ctx: ptr JSContext, m: ptr JSModuleDef, name: cstring, val: JSValue): cint
proc JS_SetModulePrivateValue*(ctx: ptr JSContext, m: ptr JSModuleDef, val: JSValue): cint
proc JS_GetModulePrivateValue*(ctx: ptr JSContext, m: ptr JSModuleDef): JSValue
proc JS_ParseJSON*(ctx: ptr JSContext, buf: cstring, bufLen: csize_t, filename: cstring): JSValue
# For strings handed back to QuickJS that it will js_free — module names from
# a normaliser callback.
proc js_strdup*(ctx: ptr JSContext, str: cstring): cstring

# Job execution (needed for proper module cleanup)
proc JS_ExecutePendingJob*(rt: ptr JSRuntime, pctx: ptr ptr JSContext): cint

# Garbage collection
proc JS_RunGC*(rt: ptr JSRuntime)
proc JS_SetGCThreshold*(rt: ptr JSRuntime, gcThreshold: csize_t)

# Resource ceilings. JS_NewRuntime leaves the malloc limit unset (unlimited)
# and the stack at JS_DEFAULT_STACK_SIZE; newQuickJS sets both explicitly.
proc JS_SetMemoryLimit*(rt: ptr JSRuntime, limit: csize_t)
proc JS_SetMaxStackSize*(rt: ptr JSRuntime, stackSize: csize_t)
proc JS_SetInterruptHandler*(rt: ptr JSRuntime, cb: JSInterruptHandler, opaque: pointer)
proc JS_ComputeMemoryUsage*(rt: ptr JSRuntime, s: ptr JSMemoryUsage)
# What compiled functions keep of their source (JS_STRIP_SOURCE: the text
# Function.prototype.toString returns).
proc JS_SetStripInfo*(rt: ptr JSRuntime, flags: cint)

# Bytecode serialization
proc JS_WriteObject*(ctx: ptr JSContext, psize: ptr csize_t, obj: JSValueConst, flags: cint): ptr uint8
proc JS_ReadObject*(ctx: ptr JSContext, buf: ptr uint8, bufLen: csize_t, flags: cint): JSValue

{.pop.}

const JS_STRIP_SOURCE* = 1.cint ## quickjs.h: strip source code
const JS_STRIP_DEBUG* = 2.cint ## quickjs.h: strip all debug info, source included

# Bytecode evaluation from quickjs-libc.h (not built on embedded/wasm)
when quickjsLibc:
  {.push importc, header: "quickjs/quickjs-libc.h".}
  proc js_std_eval_binary*(ctx: ptr JSContext, buf: ptr uint8, bufLen: csize_t, flags: cint)
  {.pop.}

# JavaScript evaluation flags. These must match the bundled quickjs.h — the
# two below were each one bit too high, so JS_EVAL_FLAG_COMPILE_ONLY actually
# set JS_EVAL_FLAG_BACKTRACE_BARRIER: the code ran instead of being compiled,
# and the caller got a value (a Promise, for a module) where it expected
# bytecode. compileToBytecode has been quietly serialising the wrong thing.
const
  JS_GPN_STRING_MASK* = (1 shl 0)
  JS_GPN_ENUM_ONLY* = (1 shl 4)
  JS_EVAL_TYPE_GLOBAL* = 0
  JS_EVAL_TYPE_MODULE* = 1
  JS_EVAL_FLAG_STRICT* = (1 shl 3)
  JS_EVAL_FLAG_COMPILE_ONLY* = (1 shl 5)
  JS_EVAL_FLAG_BACKTRACE_BARRIER* = (1 shl 6)
  JS_EVAL_FLAG_ASYNC* = (1 shl 7)
  # quickts (https://github.com/FrameOS/quickts): the bundled QuickJS parses
  # TypeScript and JSX itself when asked. Off, the parser is byte-for-byte
  # upstream's, so plain JavaScript never sees either pass.
  JS_EVAL_FLAG_TYPESCRIPT* = (1 shl 8)
  JS_EVAL_FLAG_JSX* = (1 shl 9)

proc quicktsFlagsFor*(filename: string): cint =
  ## The parser passes a source file gets, by extension. Matches
  ## quickts_eval_flags() in quickjs.h for the extensions it knows; the
  ## difference is the default. A scene app's main file has always had both
  ## passes run over it whatever it was called (`app.ts` with JSX in it works
  ## and has for years), so anything that is not explicitly JavaScript gets
  ## both. JSX is safe to leave on: it only claims a `<` that would otherwise
  ## be a syntax error. Real `.js` stays on the untouched parser, where a
  ## `f < a > (b)` comparison still means what JavaScript says it means.
  if filename.endsWith(".js") or filename.endsWith(".mjs") or filename.endsWith(".cjs"):
    0
  elif filename.endsWith(".jsx"):
    JS_EVAL_FLAG_JSX
  else:
    JS_EVAL_FLAG_TYPESCRIPT or JS_EVAL_FLAG_JSX

# Property flags
const
  JS_PROP_CONFIGURABLE* = (1 shl 0)
  JS_PROP_WRITABLE* = (1 shl 1)
  JS_PROP_ENUMERABLE* = (1 shl 2)

# Bytecode serialization flags
const
  JS_WRITE_OBJ_BYTECODE* = (1 shl 0)
  JS_WRITE_OBJ_BSWAP* = (1 shl 1)
  JS_READ_OBJ_BYTECODE* = (1 shl 0)

# C Function types
const
  JS_CFUNC_generic* = 0
  JS_CFUNC_generic_magic* = 1

# Constants as procs that call the C macros.
# NOTE: these must assign to `result` instead of emitting a bare C `return`:
# a raw return skips the epilogue Nim generates with --stackTrace:on
# (popFrame), which leaves `framePtr` pointing at a dead stack frame and
# crashes on the next instrumented call.
proc jsUndefined*(ctx: ptr JSContext): JSValue =
  ## Return JavaScript undefined value
  {.emit: "`result` = JS_UNDEFINED;".}

proc jsNull*(ctx: ptr JSContext): JSValue =
  ## Return JavaScript null value
  {.emit: "`result` = JS_NULL;".}

proc jsTrue*(ctx: ptr JSContext): JSValue =
  ## Return JavaScript true value
  {.emit: "`result` = JS_TRUE;".}

proc jsFalse*(ctx: ptr JSContext): JSValue =
  ## Return JavaScript false value
  {.emit: "`result` = JS_FALSE;".}

# High-level wrapper types
type
  # Nim function signatures that can be registered (context-aware)
  #
  # AUTOMATIC MEMORY MANAGEMENT:
  # JSValue arguments passed to fixed-arity functions (NimFunction1/2/3) are
  # automatically freed by the trampoline - you don't need to call JS_FreeValue!
  #
  # For variadic functions (NimFunctionVariadic), the args sequence elements
  # are also automatically freed by the trampoline.
  #
  # Example (no manual freeing needed):
  #   proc myFunc(ctx: ptr JSContext, arg: JSValue): JSValue =
  #     let str = toNimString(ctx, arg)
  #     # No need to call JS_FreeValue(ctx, arg) - handled automatically!
  #     return nimStringToJS(ctx, "processed: " & str)
  #
  NimFunction0* = proc(ctx: ptr JSContext): JSValue {.nimcall, raises: [Exception].}
  NimFunction1* = proc(ctx: ptr JSContext, arg: JSValue): JSValue {.nimcall, raises: [Exception].}
  NimFunction2* = proc(ctx: ptr JSContext, arg1, arg2: JSValue): JSValue {.nimcall, raises: [Exception].}
  NimFunction3* = proc(ctx: ptr JSContext, arg1, arg2, arg3: JSValue): JSValue {.nimcall, raises: [Exception].}
  NimFunctionVariadic* = proc(ctx: ptr JSContext, args: seq[JSValue]): JSValue {.nimcall, raises: [Exception].}

  # Function registry entry
  NimFunctionKind* = enum
    nimFunc0 = 0, nimFunc1, nimFunc2, nimFunc3, nimFuncVar

  NimFunctionEntry* = object
    case kind*: NimFunctionKind
    of nimFunc0: func0*: NimFunction0
    of nimFunc1: func1*: NimFunction1
    of nimFunc2: func2*: NimFunction2
    of nimFunc3: func3*: NimFunction3
    of nimFuncVar: funcVar*: NimFunctionVariadic

  JsExecutionGuard* = object
    ## Runtime-level state the QuickJS interrupt handler reads to decide
    ## whether the running script has outstayed its welcome. One per runtime,
    ## raw memory (the handler runs on the C stack below Nim), freed in close.
    ##
    ## `deadline` bounds *interpreter* time, not wall time: a binding that
    ## blocks on HTTP is not the scene spinning, so enterNativeCall /
    ## leaveNativeCall push the deadline out by however long the native call
    ## took. Without that, a legitimate 60s fetch would look like a runaway
    ## loop.
    armed*: bool
    tripped*: bool
    ## The trip was the run's wall-clock deadline (run_budget.nim), not this
    ## guard's interpreter-time budget; the error message names which.
    wallTripped*: bool
    deadline*: MonoTime
    budgetMs*: int
    defaultBudgetMs*: int
    nativeDepth*: int
    nativeEnteredAt*: MonoTime

  JsHeapBudget* = object
    ## One scene's JS heap ceiling, shared by every runtime the scene creates
    ## (its scene context and one per JS app node). Raw memory the allocator
    ## callbacks read on the C stack; layout matches fos_js_heap_budget_t in
    ## embedded/esp32/components/frameos_quickjs/fos_qjs_glue.h.
    limitBytes*: csize_t
    usedBytes*: csize_t

  JsRuntimeAccount* = object
    ## One ESP32 runtime's malloc opaque (fos_js_runtime_account_t in
    ## fos_qjs_glue.h, same layout): the scene budget it draws on and the
    ## bytes its allocations hold, which the glue's allocator keeps in step
    ## with QuickJS's malloc_size. Raw memory, freed after JS_FreeRuntime.
    budget*: ptr JsHeapBudget
    bytes*: csize_t

  # Context data to pass to C callbacks
  BurritoContextData* = object
    functions*: Table[cint, NimFunctionEntry]
    context*: ptr JSContext
    guard*: ptr JsExecutionGuard
    boundId*: cint ## The function this context's bound functions call (registerBound).

  QuickJSConfig* = object
    ## Configuration for QuickJS instance creation
    includeStdLib*: bool     ## Include std module (default: false)
    includeOsLib*: bool      ## Include os module (default: false)
    enableStdHandlers*: bool ## Enable std event handlers (default: false)
    memoryLimitBytes*: int   ## JS heap ceiling per runtime; 0 leaves it unlimited
    maxStackSizeBytes*: int  ## JS stack ceiling; 0 keeps QuickJS's default
    executionTimeoutMs*: int ## Interpreter-time ceiling per entry; 0 disables
    heapBudget*: ptr JsHeapBudget ## Shared per-scene heap ceiling (nil: only the per-runtime limit)
    systemHeap*: bool ## the system runtime's (runtime.nim `systemJs`): on an ESP32 its heap is the arena reserved at boot

  QuickJS* = object
    ## QuickJS wrapper object containing runtime and context
    ##
    ## ⚠️  THREAD SAFETY WARNING:
    ## QuickJS instances are NOT thread-safe. You must either:
    ## 1. Access each QuickJS instance from only one thread (recommended), OR
    ## 2. Use external synchronization (Lock/Mutex) around ALL QuickJS method calls
    ##    if sharing an instance across threads
    ##
    ## Each thread should ideally have its own QuickJS instance for best performance.
    runtime*: ptr JSRuntime
    context*: ptr JSContext
    contextData*: ptr BurritoContextData
    nextFunctionId*: cint
    config*: QuickJSConfig
    guard*: ptr JsExecutionGuard
    account*: ptr JsRuntimeAccount ## the ESP32's; nil elsewhere

  JSException* = object of CatchableError
    jsValue*: JSValue

# ---- execution guard ------------------------------------------------------
# Scene JS is untrusted: on a cloud-managed frame it arrives from the provider,
# and even locally it is user-authored. `while (true) {}` used to wedge the
# render thread forever — QuickJS runs to completion and the eval happens under
# sceneJsLock on the thread that draws the panel. These ceilings turn that into
# a scene error instead of a dead frame.

const
  DefaultJsMemoryLimitBytes* = when defined(frameosEmbedded):
      0            # fos_js_new_runtime sets the PSRAM-sized limit itself
    else:
      256 * 1024 * 1024
  DefaultJsMaxStackBytes* = when defined(frameosEmbedded):
      0            # ditto: the render task's stack budget lives in the glue
    else:
      256 * 1024   # QuickJS's own JS_DEFAULT_STACK_SIZE, made explicit
  # Deliberately generous. The job is to turn "this frame never renders again"
  # into "one scene logged an error", not to police slow-but-honest scenes: a
  # complex render on an ESP32-S3 is seconds of interpreter time, and a false
  # positive here would be a worse bug than the hang it replaces. Operators who
  # want a tighter leash set js.executionTimeoutMs in frame.json.
  DefaultJsExecutionTimeoutMs* = when defined(frameosEmbedded):
      20_000       # under CONFIG_ESP_TASK_WDT_TIMEOUT_S (30), which reboots
    else:
      30_000

const
  # Matches MALLOC_OVERHEAD in quickjs.c for the accounting the budget sees.
  BudgetMallocOverhead = 8
  # The scene-wide ceiling. Non-embedded: the same 256 MB one runtime used to
  # get on its own, now shared — a scene with six JS nodes no longer holds
  # 1.5 GB of headroom. Embedded: twice the glue's per-runtime cap, so a
  # scene cannot claim the whole PSRAM by having many nodes while a single
  # runtime keeps the room it has today.
  DefaultJsSceneHeapBytes* = when defined(frameosEmbedded):
      8 * 1024 * 1024
    else:
      256 * 1024 * 1024

when not defined(frameosEmbedded):
  # Budgeted allocators for JS_NewRuntime2: QuickJS's own def_malloc functions
  # (per-runtime limit only) with one more check against the scene's shared
  # JsHeapBudget. Sizes are kept in a 16-byte header so usable-size needs no
  # platform call (macOS malloc_size vs glibc malloc_usable_size vs emscripten).
  const BudgetHeaderBytes = 16
  when defined(frameosWasm):
    # Counted against the simulated board's memory, as Nim's own allocations
    # are (tools/wasm/fos_wasm_mem.c): on a board a scene's interpreter comes
    # out of the same PSRAM as its pictures. Until 2026-12-17 it was not, and
    # an app holding 6 MB of JavaScript fitted a board with 3. A refusal is
    # what QuickJS gets there too: NULL, an "out of memory" the app throws.
    proc c_malloc(size: csize_t): pointer {.importc: "fos_wasm_malloc", header: "<fos_wasm_mem.h>".}
    proc c_free(p: pointer) {.importc: "fos_wasm_free", header: "<fos_wasm_mem.h>".}
    proc c_realloc(p: pointer, size: csize_t): pointer {.importc: "fos_wasm_realloc", header: "<fos_wasm_mem.h>".}
  else:
    proc c_malloc(size: csize_t): pointer {.importc: "malloc", header: "<stdlib.h>".}
    proc c_free(p: pointer) {.importc: "free", header: "<stdlib.h>".}
    proc c_realloc(p: pointer, size: csize_t): pointer {.importc: "realloc", header: "<stdlib.h>".}

  proc budgetRaw(p: pointer): pointer {.inline.} =
    cast[pointer](cast[uint](p) - BudgetHeaderBytes.uint)

  proc budgetedUsableSize(p: ConstPointer): csize_t {.cdecl.} =
    let raw = cast[pointer](p)
    if raw == nil: 0 else: cast[ptr csize_t](budgetRaw(raw))[]

  proc budgetedMalloc(s: ptr JSMallocState, size: csize_t): pointer {.cdecl.} =
    if size == 0:
      return nil
    if s.malloc_size + size > s.malloc_limit:
      return nil
    let budget = cast[ptr JsHeapBudget](s.opaque)
    if budget != nil and budget.limitBytes > 0 and budget.usedBytes + size > budget.limitBytes:
      return nil
    let raw = c_malloc(size + BudgetHeaderBytes.csize_t)
    if raw == nil:
      return nil
    cast[ptr csize_t](raw)[] = size
    inc s.malloc_count
    s.malloc_size += size + BudgetMallocOverhead.csize_t
    if budget != nil:
      budget.usedBytes += size + BudgetMallocOverhead.csize_t
    cast[pointer](cast[uint](raw) + BudgetHeaderBytes.uint)

  proc budgetedFree(s: ptr JSMallocState, p: pointer) {.cdecl.} =
    if p == nil:
      return
    let size = budgetedUsableSize(cast[ConstPointer](p))
    dec s.malloc_count
    s.malloc_size -= size + BudgetMallocOverhead.csize_t
    let budget = cast[ptr JsHeapBudget](s.opaque)
    if budget != nil:
      let charged = size + BudgetMallocOverhead.csize_t
      budget.usedBytes = if budget.usedBytes > charged: budget.usedBytes - charged else: 0
    c_free(budgetRaw(p))

  proc budgetedRealloc(s: ptr JSMallocState, p: pointer, size: csize_t): pointer {.cdecl.} =
    if p == nil:
      return budgetedMalloc(s, size)
    if size == 0:
      budgetedFree(s, p)
      return nil
    let oldSize = budgetedUsableSize(cast[ConstPointer](p))
    if s.malloc_size + size - oldSize > s.malloc_limit:
      return nil
    let budget = cast[ptr JsHeapBudget](s.opaque)
    if budget != nil and budget.limitBytes > 0 and size > oldSize and
        budget.usedBytes + (size - oldSize) > budget.limitBytes:
      return nil
    let raw = c_realloc(budgetRaw(p), size + BudgetHeaderBytes.csize_t)
    if raw == nil:
      return nil
    cast[ptr csize_t](raw)[] = size
    s.malloc_size = s.malloc_size + size - oldSize
    if budget != nil:
      if size >= oldSize:
        budget.usedBytes += size - oldSize
      else:
        let shrink = oldSize - size
        budget.usedBytes = if budget.usedBytes > shrink: budget.usedBytes - shrink else: 0
    cast[pointer](cast[uint](raw) + BudgetHeaderBytes.uint)

  var budgetedMallocFuncs = JSMallocFunctions(
    js_malloc: budgetedMalloc,
    js_free: budgetedFree,
    js_realloc: budgetedRealloc,
    js_malloc_usable_size: budgetedUsableSize,
  )

var scriptBreathe*: proc() {.nimcall, gcsafe, raises: [].}
  ## A host whose long scripts must let other work run sets this (an ESP32:
  ## the same breath as pixie's renderBreathe); nil elsewhere. Kept here, not
  ## taken from pixie, so this module builds without pixie (the backend's JS
  ## validator compiles it alone).

proc failJs*(msg: string) {.noinline, noreturn, raises: [JSException].} =
  ## One call a failure (frameos/utils/failing.nim).
  raise newException(JSException, msg)

proc burritoInterruptHandler(rt: ptr JSRuntime, opaque: pointer): cint {.cdecl.} =
  ## Runs on the interpreter's own stack every few thousand bytecode steps.
  ## Must not allocate, raise, or re-enter QuickJS.
  ##
  ## Standing down while a native call is in flight looks odd — the handler
  ## only ever fires from the interpreter loop, so nativeDepth > 0 means a
  ## binding re-entered *this same context*. The deadline is stale during a
  ## native call (leaveNativeCall has not credited the time back yet), so
  ## judging that nested script against it would kill it for its caller's
  ## fetch. FrameOS never re-enters a context this way — a nested JS app node
  ## gets its own runtime, and therefore its own guard and its own budget — so
  ## the case this gives up on does not currently exist.
  # A long script lets its core's other tasks run, as a long raster does
  # (scriptBreathe: set on an ESP32, nil elsewhere).
  {.cast(gcsafe).}:
    let hook = scriptBreathe
    if not hook.isNil:
      hook()
  let guard = cast[ptr JsExecutionGuard](opaque)
  if guard == nil:
    return 0
  # The run's wall clock (run_budget.nim) counts everything and applies even
  # when the interpreter-time budget is disabled or paused for a native call.
  if renderDeadlinePassed():
    guard.tripped = true
    guard.wallTripped = true
    return 1
  if not guard.armed or guard.nativeDepth > 0:
    return 0
  if getMonoTime() < guard.deadline:
    return 0
  guard.tripped = true
  return 1

proc enterNativeCall*(guard: ptr JsExecutionGuard) =
  ## Stop the interpreter clock while a Nim binding runs.
  if guard == nil or not guard.armed:
    return
  if guard.nativeDepth == 0:
    guard.nativeEnteredAt = getMonoTime()
  inc guard.nativeDepth

proc leaveNativeCall*(guard: ptr JsExecutionGuard) =
  if guard == nil or not guard.armed or guard.nativeDepth == 0:
    return
  dec guard.nativeDepth
  if guard.nativeDepth == 0:
    guard.deadline = guard.deadline + (getMonoTime() - guard.nativeEnteredAt)
  # A binding that came back after the render deadline: the interrupt handler
  # will stop the script at its next check; say why when it does.
  if renderDeadlinePassed():
    guard.tripped = true
    guard.wallTripped = true

proc armGuard(guard: ptr JsExecutionGuard, timeoutMs: int): bool =
  ## Start (or leave running) the interpreter-time budget for one entry into
  ## JS. Returns true when this call is the one that armed it, so the matching
  ## disarm only fires on the outermost entry — a binding that calls back into
  ## JS must not reset its caller's budget.
  if guard == nil:
    return false
  let budget = if timeoutMs >= 0: timeoutMs else: guard.defaultBudgetMs
  if budget <= 0 or guard.armed:
    return false
  guard.armed = true
  guard.tripped = false
  guard.wallTripped = false
  guard.budgetMs = budget
  guard.nativeDepth = 0
  guard.deadline = getMonoTime() + initDuration(milliseconds = budget)
  return true

proc disarmGuard(guard: ptr JsExecutionGuard) =
  if guard != nil:
    guard.armed = false
    guard.nativeDepth = 0

proc guardForContext*(ctx: ptr JSContext): ptr JsExecutionGuard =
  ## The guard is runtime-level state, but the only handle most call sites have
  ## is the context, so it is mirrored into the context's opaque data.
  if ctx == nil:
    return nil
  let contextData = cast[ptr BurritoContextData](JS_GetContextOpaque(ctx))
  if contextData == nil: nil else: contextData.guard

proc armDeadline*(js: QuickJS, timeoutMs: int = -1): bool {.discardable.} =
  armGuard(js.guard, timeoutMs)

proc disarmDeadline*(js: QuickJS) =
  disarmGuard(js.guard)

proc deadlineTripped*(js: QuickJS): bool =
  js.guard != nil and js.guard.tripped

proc deadlineBudgetMs*(js: QuickJS): int =
  if js.guard == nil: 0 else: js.guard.budgetMs

proc contextDeadlineTripped*(ctx: ptr JSContext): bool =
  let guard = guardForContext(ctx)
  guard != nil and guard.tripped

proc takeContextDeadlineTrip*(ctx: ptr JSContext): tuple[budgetMs: int, wallClock: bool] =
  ## Consume the tripped flag and report which ceiling was blown — the
  ## interpreter-time budget, or the run's wall-clock deadline — and how big it
  ## was, so the caller can raise a message that names the real cause.
  let guard = guardForContext(ctx)
  if guard == nil or not guard.tripped:
    return (0, false)
  let wall = guard.wallTripped
  guard.tripped = false
  guard.wallTripped = false
  if wall:
    return (max(1, renderDeadlineBudgetMs()), true)
  (guard.budgetMs, false)

proc clearContextDeadlineTrip*(ctx: ptr JSContext): int {.discardable.} =
  ## The blown budget in ms (either ceiling), 0 when nothing tripped.
  takeContextDeadlineTrip(ctx).budgetMs

const SceneHeapBudgetNote* = " (the scene's JS heap budget is shared by all of its code nodes and apps)"

const DeviceMemoryNote* = " (the frame's memory is short: "

when defined(frameosEmbedded):
  proc fos_js_take_refusal(bytes: ptr csize_t): cint {.importc, header: "fos_qjs_glue.h".}
  proc fos_psram_free_bytes(): csize_t {.importc, cdecl.}
  const FosJsRefusedByHeap = 2 # FOS_JS_REFUSED_BY_HEAP

proc describeJsError*(errorMsg: string): string =
  ## QuickJS's own text, plus what it means on a frame where that text is
  ## easy to misread: `out of memory` is the SCENE's shared ceiling
  ## (JsHeapBudget), or, on an ESP32 whose allocator says so
  ## (fos_qjs_glue.c), the device with no free block of the size asked: the
  ## one read as the other for a map that did not fit beside a 13.3" panel's
  ## canvas. Idempotent.
  if errorMsg.contains("out of memory") and not errorMsg.contains(SceneHeapBudgetNote) and
      not errorMsg.contains(DeviceMemoryNote):
    when defined(frameosEmbedded):
      var bytes: csize_t
      if fos_js_take_refusal(addr bytes) == FosJsRefusedByHeap:
        return errorMsg & DeviceMemoryNote & "no free block of " & $bytes & " bytes, " &
          $fos_psram_free_bytes() & " free)"
    return errorMsg & SceneHeapBudgetNote
  errorMsg

proc secondsText(ms: int): string =
  if ms mod 1000 == 0: $(ms div 1000) & " s"
  else: formatFloat(ms.float / 1000.0, ffDecimal, 1) & " s"

proc deadlineTripMessage*(budgetMs: int, wallClock: bool): string =
  if wallClock:
    # Name the slow request when there was one: a stalled server or weak
    # Wi-Fi is what usually eats this limit, not the script.
    let wait = slowestNativeWait()
    let limit = "render stopped at its " & secondsText(budgetMs) & " time limit"
    if wait.label.len > 0 and wait.ms >= max(5_000, budgetMs div 4):
      limit & " after waiting " & secondsText(wait.ms div 1000 * 1000) & " for " & wait.label
    else:
      limit & " (scene code and downloads count toward it)"
  else:
    "JavaScript execution exceeded its " & $budgetMs & "ms time budget and was interrupted"

template withContextDeadline*(ctx: ptr JSContext, body: untyped): untyped =
  ## Bound one entry into the interpreter from a call site that only holds a
  ## context. Re-entrant: nested uses are no-ops.
  let ctxGuard = guardForContext(ctx)
  let armedHere = armGuard(ctxGuard, -1)
  try:
    body
  finally:
    if armedHere:
      disarmGuard(ctxGuard)

proc raiseIfDeadlineTripped(js: QuickJS) =
  ## QuickJS reports an interrupt as a bare InternalError; say what really
  ## happened so the scene log names the runaway script instead of "interrupted".
  if js.deadlineTripped():
    let wall = js.guard.wallTripped
    let budget = if wall: max(1, renderDeadlineBudgetMs()) else: js.deadlineBudgetMs()
    js.guard.tripped = false
    js.guard.wallTripped = false
    failJs(deadlineTripMessage(budget, wall))

template withDeadline*(js: QuickJS, body: untyped): untyped =
  ## Bound one entry into the interpreter. Re-entrant: nested uses are no-ops.
  let armedHere = js.armDeadline()
  try:
    body
  finally:
    if armedHere:
      js.disarmDeadline()

# Value conversion helpers
proc toNimString*(ctx: ptr JSContext, val: JSValueConst): string =
  let cstr = JS_ToCString(ctx, val)
  if cstr != nil:
    result = $cstr
    JS_FreeCString(ctx, cstr) # Important: free the C string
  else:
    result = ""

proc toNimStringLen*(ctx: ptr JSContext, val: JSValueConst): string =
  ## toNimString that keeps a NUL inside the string (binary strings, text
  ## written to a file). Never for a path: a NUL would cut it in C.
  var len: csize_t
  let cstr = JS_ToCStringLen2(ctx, addr len, val, 0)
  if cstr != nil:
    result = newString(len.int)
    if len > 0:
      copyMem(addr result[0], cstr, len.int)
    JS_FreeCString(ctx, cstr)

proc toNimInt*(ctx: ptr JSContext, val: JSValueConst): int32 =
  var res: int32
  if JS_ToInt32(ctx, addr res, val) != 0: # Check for error
    # Consider getting more specific error info if possible, or a generic conversion error
    failJs("Failed to convert JSValue to int32")
  result = res

proc toNimFloat*(ctx: ptr JSContext, val: JSValueConst): float64 =
  var res: float64
  if JS_ToFloat64(ctx, addr res, val) != 0: # Check for error
    failJs("Failed to convert JSValue to float64")
  result = res

proc toNimBool*(ctx: ptr JSContext, val: JSValueConst): bool =
  JS_ToBool(ctx, val) != 0

proc toNimInt64Ext*(ctx: ptr JSContext, val: JSValueConst): int64 =
  var res: int64
  if JS_ToInt64Ext(ctx, addr res, val) != 0:
    failJs("Failed to convert JSValue to int64")
  result = res

# Same as above: assign to `result`, never emit a bare C `return`.
proc jsIsUndefined*(val: JSValueConst): bool =
  {.emit: "`result` = JS_IsUndefined(`val`);".}

proc jsIsNull*(val: JSValueConst): bool =
  {.emit: "`result` = JS_IsNull(`val`);".}

proc jsIsBool*(val: JSValueConst): bool =
  {.emit: "`result` = JS_IsBool(`val`);".}

proc jsIsNumber*(val: JSValueConst): bool =
  {.emit: "`result` = JS_IsNumber(`val`);".}

proc jsIsString*(val: JSValueConst): bool =
  {.emit: "`result` = JS_IsString(`val`);".}

proc jsIsObject*(val: JSValueConst): bool =
  {.emit: "`result` = JS_IsObject(`val`);".}

proc jsIsBigInt*(ctx: ptr JSContext, val: JSValueConst): bool =
  {.emit: "`result` = JS_IsBigInt(`ctx`, `val`);".}

proc jsBytes*(ctx: ptr JSContext, val: JSValueConst): tuple[data: ptr UncheckedArray[uint8], len: int] =
  ## The bytes a typed array (a Uint8Array, a Uint8ClampedArray, any other
  ## view) holds, in place, and never past the view. `(nil, 0)` for any other
  ## value, with no exception left pending.
  ##
  ## Good only until JavaScript runs again: any code of the scene's can
  ## detach the buffer (`transfer`) or resize it, and the pointer is then
  ## into freed memory. Take it last, after every read of an argument that
  ## can call back (a property of an object the caller made, a conversion of
  ## anything that is not already a number or a string), and call nothing of
  ## QuickJS's that can run a getter, a proxy or a setter while it is held.
  var offset, length, perElement: csize_t
  let buffer = JS_GetTypedArrayBuffer(ctx, val, addr offset, addr length, addr perElement)
  if JS_IsException(buffer) != 0:
    JS_FreeValue(ctx, JS_GetException(ctx))
    return (nil, 0)
  var size: csize_t
  let base = JS_GetArrayBuffer(ctx, addr size, buffer)
  JS_FreeValue(ctx, buffer)
  if base == nil:
    JS_FreeValue(ctx, JS_GetException(ctx)) # detached
    return (nil, 0)
  if offset.int + length.int > size.int:
    return (nil, 0)
  (cast[ptr UncheckedArray[uint8]](addr base[offset.int]), length.int)

# Conversion from Nim types to JSValue
proc nimStringToJS*(ctx: ptr JSContext, str: string): JSValue =
  JS_NewStringLen(ctx, str.cstring, str.len.csize_t)

proc nimIntToJS*(ctx: ptr JSContext, val: int32): JSValue =
  JS_NewInt32(ctx, val)

proc nimFloatToJS*(ctx: ptr JSContext, val: float64): JSValue =
  JS_NewFloat64(ctx, val)

proc nimBoolToJS*(ctx: ptr JSContext, val: bool): JSValue =
  JS_NewBool(ctx, if val: 1 else: 0)

# Advanced type marshaling functions are added after basic functions are defined

# High-level type checking helpers (fallback implementation for compatibility)
proc isUndefined*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Check if converting to string gives "undefined"
  let str = toNimString(ctx, val)
  result = str == "undefined"

proc isNull*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Check if converting to string gives "null"
  let str = toNimString(ctx, val)
  result = str == "null"

proc isBool*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Try converting to bool and check if the string representation is "true" or "false"
  let str = toNimString(ctx, val)
  result = str == "true" or str == "false"

proc isNumber*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Try to convert to number - if it throws, it's not a number
  try:
    discard toNimFloat(ctx, val)
    result = true
  except:
    result = false

proc isString*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Check if it's quoted in JSON representation
  let str = toNimString(ctx, val)
  var isNumeric = false
  try:
    discard parseFloat(str)
    isNumeric = true
  except:
    isNumeric = false
  result = not (str == "null" or str == "undefined" or str == "true" or str == "false" or isNumeric)

proc isObject*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Check if string representation starts with { or [
  let str = toNimString(ctx, val)
  result = str.startsWith("{") or str == "[object Object]"

proc isArray*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Check if string representation starts with [
  let str = toNimString(ctx, val)
  result = str.startsWith("[") and not str.startsWith("[object")

proc isFunction*(ctx: ptr JSContext, val: JSValueConst): bool =
  # Check if string representation contains "function"
  let str = toNimString(ctx, val)
  result = str.contains("function")

# High-level object manipulation helpers
proc getProperty*(ctx: ptr JSContext, obj: JSValueConst, key: string): JSValue =
  ## Get a property from a JavaScript object by string key
  JS_GetPropertyStr(ctx, obj, key.cstring)

proc setProperty*(ctx: ptr JSContext, obj: JSValueConst, key: string, value: JSValue): bool =
  ## Set a property on a JavaScript object by string key
  JS_SetPropertyStr(ctx, obj, key.cstring, value) >= 0

proc getArrayElement*(ctx: ptr JSContext, arr: JSValueConst, index: uint32): JSValue =
  ## Get an element from a JavaScript array by index
  JS_GetPropertyUint32(ctx, arr, index)

proc setArrayElement*(ctx: ptr JSContext, arr: JSValueConst, index: uint32, value: JSValue): bool =
  ## Set an element in a JavaScript array by index
  JS_SetPropertyUint32(ctx, arr, index, value) >= 0

proc newArray*(ctx: ptr JSContext): JSValue =
  ## Create a new JavaScript array
  JS_NewArray(ctx)

proc getArrayLength*(ctx: ptr JSContext, arr: JSValueConst): uint32 =
  ## Get the length of a JavaScript array
  let lengthVal = getProperty(ctx, arr, "length")
  defer: JS_FreeValue(ctx, lengthVal)
  if isNumber(ctx, lengthVal):
    result = toNimInt(ctx, lengthVal).uint32
  else:
    result = 0

# Auto-freeing convenience functions for common patterns

proc getPropertyValue*[T](ctx: ptr JSContext, obj: JSValueConst, key: string, target: typedesc[T]): T =
  ## Get a property value and automatically convert to Nim type with automatic memory management
  let jsVal = getProperty(ctx, obj, key)
  defer: JS_FreeValue(ctx, jsVal)

  when T is string:
    result = toNimString(ctx, jsVal)
  elif T is int32:
    result = toNimInt(ctx, jsVal)
  elif T is int:
    result = toNimInt(ctx, jsVal).int
  elif T is float64:
    # Use type checking for robust conversion
    if isNumber(ctx, jsVal):
      result = toNimFloat(ctx, jsVal)
    else:
      result = 0.0
  elif T is float:
    # Use type checking for robust conversion
    if isNumber(ctx, jsVal):
      result = toNimFloat(ctx, jsVal).float
    else:
      result = 0.0
  elif T is bool:
    result = toNimBool(ctx, jsVal)
  else:
    {.error: "Unsupported type for getPropertyValue".}

proc getArrayElementValue*[T](ctx: ptr JSContext, arr: JSValueConst, index: uint32, target: typedesc[T]): T =
  ## Get an array element value and automatically convert to Nim type with automatic memory management
  let jsVal = getArrayElement(ctx, arr, index)
  defer: JS_FreeValue(ctx, jsVal)

  when T is string:
    result = toNimString(ctx, jsVal)
  elif T is int32:
    result = toNimInt(ctx, jsVal)
  elif T is int:
    result = toNimInt(ctx, jsVal).int
  elif T is float64:
    # Use type checking for robust conversion
    if isNumber(ctx, jsVal):
      result = toNimFloat(ctx, jsVal)
    else:
      result = 0.0
  elif T is float:
    # Use type checking for robust conversion
    if isNumber(ctx, jsVal):
      result = toNimFloat(ctx, jsVal).float
    else:
      result = 0.0
  elif T is bool:
    result = toNimBool(ctx, jsVal)
  else:
    {.error: "Unsupported type for getArrayElementValue".}

template withGlobalObject*(ctx: ptr JSContext, globalVar: untyped, body: untyped): untyped =
  ## Automatically manage the global object lifetime in a scoped block
  let globalVar = JS_GetGlobalObject(ctx)
  defer: JS_FreeValue(ctx, globalVar)
  body

template withProperty*(ctx: ptr JSContext, obj: JSValueConst, key: string, propVar: untyped, body: untyped): untyped =
  ## Automatically manage a property value lifetime in a scoped block
  let propVar = getProperty(ctx, obj, key)
  defer: JS_FreeValue(ctx, propVar)
  body

template withArrayElement*(ctx: ptr JSContext, arr: JSValueConst, index: uint32, elemVar: untyped,
    body: untyped): untyped =
  ## Automatically manage an array element lifetime in a scoped block
  let elemVar = getArrayElement(ctx, arr, index)
  defer: JS_FreeValue(ctx, elemVar)
  body

# High-level convenience functions that combine common patterns

proc setGlobalProperty*[T](ctx: ptr JSContext, name: string, value: T): bool =
  ## Set a global property with automatic memory management
  withGlobalObject(ctx, globalObj):
    when T is string:
      result = setProperty(ctx, globalObj, name, nimStringToJS(ctx, value))
    elif T is int32:
      result = setProperty(ctx, globalObj, name, nimIntToJS(ctx, value))
    elif T is int:
      result = setProperty(ctx, globalObj, name, nimIntToJS(ctx, value.int32))
    elif T is float64:
      result = setProperty(ctx, globalObj, name, nimFloatToJS(ctx, value))
    elif T is float:
      result = setProperty(ctx, globalObj, name, nimFloatToJS(ctx, value.float64))
    elif T is bool:
      result = setProperty(ctx, globalObj, name, nimBoolToJS(ctx, value))
    else:
      result = setProperty(ctx, globalObj, name, nimStringToJS(ctx, $value))

proc getGlobalProperty*[T](ctx: ptr JSContext, name: string, target: typedesc[T]): T =
  ## Get a global property value with automatic memory management
  withGlobalObject(ctx, globalObj):
    result = getPropertyValue(ctx, globalObj, name, T)

# More idiomatic Nim syntax using explicit type helpers
proc get*[T](ctx: ptr JSContext, name: string, t: typedesc[T]): T =
  ## Get a global property value: ctx.get("userName", string)
  getGlobalProperty(ctx, name, T)

proc set*[T](ctx: ptr JSContext, name: string, value: T) =
  ## Set a global property value: ctx.set("userName", "Alice")
  discard setGlobalProperty(ctx, name, value)

# Even more idiomatic with method call syntax
proc `[]=`*[T](ctx: ptr JSContext, name: string, value: T) =
  ## Set a global property value using idiomatic syntax for assignment to JavaScript globals
  discard setGlobalProperty(ctx, name, value)

# Type-specific getters for the most common cases
proc getString*(ctx: ptr JSContext, name: string): string =
  ## Get a global string property: ctx.getString("userName")
  getGlobalProperty(ctx, name, string)

proc getInt*(ctx: ptr JSContext, name: string): int =
  ## Get a global int property: ctx.getInt("userAge")
  getGlobalProperty(ctx, name, int)

proc getFloat*(ctx: ptr JSContext, name: string): float64 =
  ## Get a global float property: ctx.getFloat("userScore")
  getGlobalProperty(ctx, name, float64)

proc getBool*(ctx: ptr JSContext, name: string): bool =
  ## Get a global bool property: ctx.getBool("isActive")
  getGlobalProperty(ctx, name, bool)

# Create a special return type that can auto-convert to many types
type
  JSAutoValue* = object
    ctx: ptr JSContext
    name: string

proc get*(ctx: ptr JSContext, name: string): JSAutoValue =
  ## Get a property that can auto-convert to the expected type
  ## Usage: let magicText: string = ctx.get("magic")  # auto-converts to string
  ##        let magicNumber: int = ctx.get("number")   # auto-converts to int
  JSAutoValue(ctx: ctx, name: name)

# Converter procs for automatic type conversion
converter toStringFromAuto*(val: JSAutoValue): string =
  getGlobalProperty(val.ctx, val.name, string)

converter toIntFromAuto*(val: JSAutoValue): int =
  getGlobalProperty(val.ctx, val.name, int)

converter toInt32FromAuto*(val: JSAutoValue): int32 =
  getGlobalProperty(val.ctx, val.name, int32)

converter toFloatFromAuto*(val: JSAutoValue): float64 =
  getGlobalProperty(val.ctx, val.name, float64)

converter toBoolFromAuto*(val: JSAutoValue): bool =
  getGlobalProperty(val.ctx, val.name, bool)

# String representation for JSAutoValue (defaults to string conversion)
proc `$`*(val: JSAutoValue): string =
  getGlobalProperty(val.ctx, val.name, string)

# Auto-type detection and conversion
type
  JSValueKind* = enum
    jvkString, jvkInt, jvkFloat, jvkBool, jvkNull, jvkUndefined, jvkObject, jvkArray

  JSAutoDetectedValue* = object
    case kind*: JSValueKind
    of jvkString: strVal*: string
    of jvkInt: intVal*: int
    of jvkFloat: floatVal*: float64
    of jvkBool: boolVal*: bool
    of jvkNull: discard
    of jvkUndefined: discard
    of jvkObject: objRepr*: string # JSON representation
    of jvkArray: arrRepr*: string  # JSON representation

proc autoDetect*(ctx: ptr JSContext, name: string): JSAutoDetectedValue =
  ## Automatically detect the JavaScript type and return appropriate Nim value
  withGlobalObject(ctx, globalObj):
    let jsVal = getProperty(ctx, globalObj, name)
    defer: JS_FreeValue(ctx, jsVal)

    if isUndefined(ctx, jsVal):
      result = JSAutoDetectedValue(kind: jvkUndefined)
    elif isNull(ctx, jsVal):
      result = JSAutoDetectedValue(kind: jvkNull)
    elif isBool(ctx, jsVal):
      result = JSAutoDetectedValue(kind: jvkBool, boolVal: toNimBool(ctx, jsVal))
    elif isNumber(ctx, jsVal):
      let floatVal = toNimFloat(ctx, jsVal)
      # Check if it's an integer
      if floatVal == floatVal.int.float64:
        result = JSAutoDetectedValue(kind: jvkInt, intVal: floatVal.int)
      else:
        result = JSAutoDetectedValue(kind: jvkFloat, floatVal: floatVal)
    elif isArray(ctx, jsVal):
      result = JSAutoDetectedValue(kind: jvkArray, arrRepr: toNimString(ctx, jsVal))
    elif isObject(ctx, jsVal):
      result = JSAutoDetectedValue(kind: jvkObject, objRepr: toNimString(ctx, jsVal))
    elif isString(ctx, jsVal):
      result = JSAutoDetectedValue(kind: jvkString, strVal: toNimString(ctx, jsVal))
    else:
      # Fallback to string
      result = JSAutoDetectedValue(kind: jvkString, strVal: toNimString(ctx, jsVal))

# String representation for auto-detected values
proc `$`*(val: JSAutoDetectedValue): string =
  case val.kind
  of jvkString: val.strVal
  of jvkInt: $val.intVal
  of jvkFloat: $val.floatVal
  of jvkBool: $val.boolVal
  of jvkNull: "null"
  of jvkUndefined: "undefined"
  of jvkObject: val.objRepr
  of jvkArray: val.arrRepr

# Convenience function for auto-detection
proc detectType*(ctx: ptr JSContext, name: string): JSAutoDetectedValue =
  ## Detect the actual JavaScript type and return the appropriate Nim value
  ## Usage: let value = ctx.detectType("someProperty")
  ##        echo "Type: ", value.kind, ", Value: ", value
  autoDetect(ctx, name)

# Scoped template for idiomatic property access within a context
template withIdiomatic*(ctx: ptr JSContext, body: untyped): untyped =
  ## Enable idiomatic syntax for JS objects and arrays within a scope
  template `[]`[T](obj: JSValueConst, name: string): T =
    getPropertyValue(ctx, obj, name, T)

  template `[]=`[T](obj: JSValueConst, name: string, value: T) =
    when T is string:
      discard setProperty(ctx, obj, name, nimStringToJS(ctx, value))
    elif T is int32:
      discard setProperty(ctx, obj, name, nimIntToJS(ctx, value))
    elif T is int:
      discard setProperty(ctx, obj, name, nimIntToJS(ctx, value.int32))
    elif T is float64:
      discard setProperty(ctx, obj, name, nimFloatToJS(ctx, value))
    elif T is float:
      discard setProperty(ctx, obj, name, nimFloatToJS(ctx, value.float64))
    elif T is bool:
      discard setProperty(ctx, obj, name, nimBoolToJS(ctx, value))
    else:
      discard setProperty(ctx, obj, name, nimStringToJS(ctx, $value))

  template `[]`[T](arr: JSValueConst, index: uint32): T =
    getArrayElementValue(ctx, arr, index, T)

  template `[]=`[T](arr: JSValueConst, index: uint32, value: T) =
    when T is string:
      discard setArrayElement(ctx, arr, index, nimStringToJS(ctx, value))
    elif T is int32:
      discard setArrayElement(ctx, arr, index, nimIntToJS(ctx, value))
    elif T is int:
      discard setArrayElement(ctx, arr, index, nimIntToJS(ctx, value.int32))
    elif T is float64:
      discard setArrayElement(ctx, arr, index, nimFloatToJS(ctx, value))
    elif T is float:
      discard setArrayElement(ctx, arr, index, nimFloatToJS(ctx, value.float64))
    elif T is bool:
      discard setArrayElement(ctx, arr, index, nimBoolToJS(ctx, value))
    else:
      discard setArrayElement(ctx, arr, index, nimStringToJS(ctx, $value))

  body

proc iterateArray*(ctx: ptr JSContext, arr: JSValueConst, callback: proc(ctx: ptr JSContext, index: uint32,
    element: JSValueConst)) =
  ## Iterate over array elements with automatic memory management for each element
  let length = getArrayLength(ctx, arr)
  for i in 0..<length:
    withArrayElement(ctx, arr, i, element):
      callback(ctx, i, element)

proc collectArray*[T](ctx: ptr JSContext, arr: JSValueConst, target: typedesc[T]): seq[T] =
  ## Collect array elements into a Nim sequence with automatic memory management
  let length = getArrayLength(ctx, arr)
  result = newSeq[T](length)
  for i in 0..<length:
    result[i] = getArrayElementValue(ctx, arr, i, T)

# Advanced type marshaling functions

# Sequence to JavaScript array conversion
proc seqToJS*[T](ctx: ptr JSContext, s: seq[T]): JSValue =
  ## Convert a Nim sequence to a JavaScript array
  let arr = newArray(ctx)
  for i, item in s:
    when T is string:
      discard setArrayElement(ctx, arr, i.uint32, nimStringToJS(ctx, item))
    elif T is int or T is int32:
      discard setArrayElement(ctx, arr, i.uint32, nimIntToJS(ctx, item.int32))
    elif T is float or T is float64:
      discard setArrayElement(ctx, arr, i.uint32, nimFloatToJS(ctx, item.float64))
    elif T is bool:
      discard setArrayElement(ctx, arr, i.uint32, nimBoolToJS(ctx, item))
    else:
      # For complex types, convert to string representation
      discard setArrayElement(ctx, arr, i.uint32, nimStringToJS(ctx, $item))
  return arr

# Table to JavaScript object conversion
proc tableToJS*[K, V](ctx: ptr JSContext, t: Table[K, V]): JSValue =
  ## Convert a Nim Table to a JavaScript object
  let obj = JS_NewObject(ctx)
  for key, value in t:
    let keyStr = when K is string: key else: $key
    when V is string:
      discard setProperty(ctx, obj, keyStr, nimStringToJS(ctx, value))
    elif V is int or V is int32:
      discard setProperty(ctx, obj, keyStr, nimIntToJS(ctx, value.int32))
    elif V is float or V is float64:
      discard setProperty(ctx, obj, keyStr, nimFloatToJS(ctx, value.float64))
    elif V is bool:
      discard setProperty(ctx, obj, keyStr, nimBoolToJS(ctx, value))
    else:
      # For complex types, convert to string representation
      discard setProperty(ctx, obj, keyStr, nimStringToJS(ctx, $value))
  return obj

# Tuple conversions for common tuple types
proc nimTupleToJSArray*[T](ctx: ptr JSContext, tup: T): JSValue =
  ## Convert a Nim tuple to a JavaScript array
  let arr = newArray(ctx)

  when T is (string, int):
    discard setArrayElement(ctx, arr, 0, nimStringToJS(ctx, tup[0]))
    discard setArrayElement(ctx, arr, 1, nimIntToJS(ctx, tup[1].int32))
  elif T is (string, string):
    discard setArrayElement(ctx, arr, 0, nimStringToJS(ctx, tup[0]))
    discard setArrayElement(ctx, arr, 1, nimStringToJS(ctx, tup[1]))
  elif T is (int, int):
    discard setArrayElement(ctx, arr, 0, nimIntToJS(ctx, tup[0].int32))
    discard setArrayElement(ctx, arr, 1, nimIntToJS(ctx, tup[1].int32))

  return arr

# Convert JSValue arguments to a sequence
proc jsArgsToSeq*(ctx: ptr JSContext, argc: cint, argv: ptr JSValueConst): seq[JSValue] =
  result = newSeq[JSValue](argc)
  for i in 0..<argc:
    result[i] = JS_DupValue(ctx, cast[ptr UncheckedArray[JSValueConst]](argv)[i])

# Generic C function trampoline for Nim function calls
proc nimFunctionTrampolineInner(ctx: ptr JSContext, contextData: ptr BurritoContextData, argc: cint,
    argv: ptr JSValueConst, magic: cint): JSValue =
  ## Calls the registered Nim function the magic id names and maps Nim
  ## exceptions onto JavaScript ones. The budget bookkeeping around the call
  ## lives in nimFunctionTrampoline.
  try:
    let funcEntry = contextData.functions[magic]

    case funcEntry.kind
    of nimFunc0:
      # No arguments
      return funcEntry.func0(ctx)
    of nimFunc1:
      # One argument - automatically free the duplicated argument
      if argc >= 1:
        let arg = JS_DupValue(ctx, cast[ptr UncheckedArray[JSValueConst]](argv)[0])
        defer: JS_FreeValue(ctx, arg)
        return funcEntry.func1(ctx, arg)
      else:
        let arg = jsUndefined(ctx)
        defer: JS_FreeValue(ctx, arg)
        return funcEntry.func1(ctx, arg)
    of nimFunc2:
      # Two arguments - automatically free the duplicated arguments
      let arg1 = if argc >= 1: JS_DupValue(ctx, cast[ptr UncheckedArray[JSValueConst]](argv)[0]) else: jsUndefined(ctx)
      let arg2 = if argc >= 2: JS_DupValue(ctx, cast[ptr UncheckedArray[JSValueConst]](argv)[1]) else: jsUndefined(ctx)
      defer:
        JS_FreeValue(ctx, arg1)
        JS_FreeValue(ctx, arg2)
      return funcEntry.func2(ctx, arg1, arg2)
    of nimFunc3:
      # Three arguments - automatically free the duplicated arguments
      let arg1 = if argc >= 1: JS_DupValue(ctx, cast[ptr UncheckedArray[JSValueConst]](argv)[0]) else: jsUndefined(ctx)
      let arg2 = if argc >= 2: JS_DupValue(ctx, cast[ptr UncheckedArray[JSValueConst]](argv)[1]) else: jsUndefined(ctx)
      let arg3 = if argc >= 3: JS_DupValue(ctx, cast[ptr UncheckedArray[JSValueConst]](argv)[2]) else: jsUndefined(ctx)
      defer:
        JS_FreeValue(ctx, arg1)
        JS_FreeValue(ctx, arg2)
        JS_FreeValue(ctx, arg3)
      return funcEntry.func3(ctx, arg1, arg2, arg3)
    of nimFuncVar:
      # Variadic
      let args = jsArgsToSeq(ctx, argc, argv)
      result = funcEntry.funcVar(ctx, args)
      # CRITICAL: Free the duplicated JSValue arguments
      for arg in args:
        JS_FreeValue(ctx, arg)
  except JSException as e:
    # Convert JSException to JavaScript exception
    let errorObj = nimStringToJS(ctx, e.msg)
    return JS_Throw(ctx, errorObj)
  except ValueError as e:
    # Convert ValueError to JavaScript TypeError
    return JS_ThrowTypeError(ctx, e.msg.cstring)
  except RangeDefect as e:
    # Convert RangeDefect to JavaScript RangeError
    return JS_ThrowRangeError(ctx, e.msg.cstring)
  except Exception as e:
    # Convert other exceptions to JavaScript Error
    let errorObj = nimStringToJS(ctx, "Nim Error: " & e.msg)
    return JS_Throw(ctx, errorObj)


when defectsJump:
  type NativeCall = object
    ctx: ptr JSContext
    data: ptr BurritoContextData
    argc, magic: cint
    argv: ptr JSValueConst
    answer: JSValue

  proc runNativeCall(env: pointer) {.cdecl.} =
    let call = cast[ptr NativeCall](env)
    call.answer = nimFunctionTrampolineInner(call.ctx, call.data, call.argc, call.argv, call.magic)

  proc guardedNativeCall(ctx: ptr JSContext, contextData: ptr BurritoContextData, argc: cint,
      argv: ptr JSValueConst, magic: cint): JSValue =
    ## A Defect stops here, an error of the script's: it must not jump across
    ## the interpreter that called (defect_guard.nim). Every native goes
    ## through it, so its guard is made without a closure.
    var call = NativeCall(ctx: ctx, data: contextData, argc: argc, magic: magic, argv: argv)
    let caught = catchDefect(runNativeCall, addr call)
    if caught.isNil: call.answer
    elif caught.ofRange: JS_ThrowRangeError(ctx, "%s", caught.msg.cstring)
    else: JS_Throw(ctx, nimStringToJS(ctx, "Nim Error: " & caught.msg))

proc nimFunctionTrampoline(ctx: ptr JSContext, thisVal: JSValueConst, argc: cint, argv: ptr JSValueConst,
    magic: cint): JSValue {.cdecl.} =
  ## Generic trampoline that calls registered Nim functions from JavaScript.
  ## Uses magic parameter as function ID to lookup the actual Nim function.
  let contextData = cast[ptr BurritoContextData](JS_GetContextOpaque(ctx))
  if contextData == nil:
    return jsUndefined(ctx)
  if magic notin contextData.functions:
    return jsUndefined(ctx)

  # Time spent in a binding (an HTTP fetch, an asset read) is not the script
  # spinning, so it must not eat the interpreter-time budget…
  let guard = contextData.guard
  enterNativeCall(guard)
  when defectsJump:
    result = guardedNativeCall(ctx, contextData, argc, argv, magic)
  else:
    result = nimFunctionTrampolineInner(ctx, contextData, argc, argv, magic)
  leaveNativeCall(guard)
  # …but it does count against the run's wall-clock deadline. A binding that
  # came back after it has passed fails right here, so a script whose last
  # statement was that slow fetch does not finish as if nothing happened; the
  # interrupt handler backs this up on the next bytecode batch, try/catch or
  # not, because the deadline stays passed.
  if guard != nil and guard.wallTripped:
    JS_FreeValue(ctx, result)
    result = JS_ThrowInternalError(ctx, "%s",
      deadlineTripMessage(max(1, renderDeadlineBudgetMs()), true).cstring)
    # Same standing as the interrupt handler's own error: scene code cannot
    # catch its way past the deadline.
    JS_SetUncatchableException(ctx, 1)

proc nimBoundTrampoline(ctx: ptr JSContext, thisVal: JSValueConst, argc: cint, argv: ptr JSValueConst, magic: cint,
    data: ptr JSValue): JSValue {.cdecl.} =
  ## A bound function called (newBoundFunction): the Nim function it stands
  ## for, with the two values it was made with, whatever it is called with.
  nimFunctionTrampoline(ctx, thisVal, 2, data, magic)

proc newBoundFunction*(ctx: ptr JSContext, a, b: JSValueConst): JSValue =
  ## A function that calls the context's bound Nim function (registerBound)
  ## with `a` and `b`, which it holds: a property's getter, made without a
  ## closure of JavaScript's (a view of an app's values, app_runtime.nim).
  let contextData = cast[ptr BurritoContextData](JS_GetContextOpaque(ctx))
  var data = [a, b]
  JS_NewCFunctionData(ctx, nimBoundTrampoline, 0, (if contextData == nil: 0.cint else: contextData.boundId), 2,
    addr data[0])

# Configuration helpers
proc defaultConfig*(): QuickJSConfig =
  ## Create default configuration (no std/os modules)
  QuickJSConfig(includeStdLib: false, includeOsLib: false, enableStdHandlers: false,
                memoryLimitBytes: DefaultJsMemoryLimitBytes,
                maxStackSizeBytes: DefaultJsMaxStackBytes,
                executionTimeoutMs: DefaultJsExecutionTimeoutMs)

proc configWithStdLib*(): QuickJSConfig =
  ## Create configuration with std module enabled
  result = defaultConfig()
  result.includeStdLib = true
  result.enableStdHandlers = true

proc configWithOsLib*(): QuickJSConfig =
  ## Create configuration with os module enabled
  result = defaultConfig()
  result.includeOsLib = true
  result.enableStdHandlers = true

proc configWithBothLibs*(): QuickJSConfig =
  ## Create configuration with both std and os modules enabled
  result = defaultConfig()
  result.includeStdLib = true
  result.includeOsLib = true
  result.enableStdHandlers = true

# Core QuickJS wrapper
proc newQuickJS*(config: QuickJSConfig = defaultConfig()): QuickJS =
  ## Create a new QuickJS instance with runtime and context
  ##
  ## ⚠️  THREAD SAFETY: The returned QuickJS instance is NOT thread-safe.
  ## Use one instance per thread or implement external locking.
  ##
  ## Parameters:
  ## - config: Configuration specifying which modules to include
  when defined(frameosEmbedded):
    # Created by the frameos_quickjs IDF component: allocators backed by
    # PSRAM (heap_caps_malloc), a stack limit sized for the render task, and
    # the scene's shared heap budget when the caller has one.
    proc fos_js_new_runtime_accounted(account: pointer): ptr JSRuntime {.importc: "fos_js_new_runtime_accounted",
        header: "fos_qjs_glue.h".}
    proc fos_js_new_runtime_system(account: pointer): ptr JSRuntime {.importc: "fos_js_new_runtime_system",
        header: "fos_qjs_glue.h".}
    let account = cast[ptr JsRuntimeAccount](alloc0(sizeof(JsRuntimeAccount)))
    account.budget = config.heapBudget
    let rt =
      if config.systemHeap: fos_js_new_runtime_system(account)
      else: fos_js_new_runtime_accounted(account)
  else:
    let account: ptr JsRuntimeAccount = nil
    # (The preview counts every scene's heap, one with no ceiling of its own
    # included; the system runtime's is an arena of its own on a board, set
    # aside in devices.ts esp32DeviceHeapBytes, so it is not counted here.)
    let rt =
      if config.heapBudget != nil or (defined(frameosWasm) and not config.systemHeap):
        JS_NewRuntime2(addr budgetedMallocFuncs, cast[pointer](config.heapBudget))
      else:
        JS_NewRuntime()
  if rt == nil:
    if account != nil:
      dealloc(account)
    failJs("Failed to create QuickJS runtime")
  # A function's own source text, kept for toString, which no app reads:
  # about 20 KB of every app interpreter's heap. Line numbers stay (errors
  # name the app's line).
  JS_SetStripInfo(rt, JS_STRIP_SOURCE)

  # Embedded sets both in fos_js_new_runtime, sized against PSRAM and the
  # render task's stack; the config defaults are 0 there so we don't undo it.
  if config.memoryLimitBytes > 0:
    JS_SetMemoryLimit(rt, config.memoryLimitBytes.csize_t)
  if config.maxStackSizeBytes > 0:
    JS_SetMaxStackSize(rt, config.maxStackSizeBytes.csize_t)

  let ctx = JS_NewContext(rt)
  if ctx == nil:
    JS_FreeRuntime(rt)
    if account != nil:
      dealloc(account)
    failJs("Failed to create QuickJS context")

  let guard = cast[ptr JsExecutionGuard](alloc0(sizeof(JsExecutionGuard)))
  guard.defaultBudgetMs = config.executionTimeoutMs
  JS_SetInterruptHandler(rt, burritoInterruptHandler, guard)

  when quickjsLibc:
    # Initialize standard handlers if requested
    if config.enableStdHandlers:
      js_std_init_handlers(rt)

    # The libc js_module_loader signature has drifted across QuickJS releases while
    # JS_SetModuleLoaderFunc stayed on the three-argument loader callback. Avoid
    # passing that version-sensitive symbol directly; FrameOS only uses isolated
    # contexts in production, and std/os modules are initialized explicitly below
    # for legacy Burrito callers.

    # Initialize std module if requested
    if config.includeStdLib:
      discard js_init_module_std(ctx, "std")

    # Initialize os module if requested
    if config.includeOsLib:
      discard js_init_module_os(ctx, "os")

    # Add std helpers if any standard library is enabled
    if config.includeStdLib or config.includeOsLib:
      js_std_add_helpers(ctx, 0, nil)

  # Create context data for function registry
  let contextData = cast[ptr BurritoContextData](alloc0(sizeof(BurritoContextData)))
  contextData.functions = initTable[int32, NimFunctionEntry]()
  contextData.context = ctx
  contextData.guard = guard

  # Set context opaque data
  JS_SetContextOpaque(ctx, contextData)

  result = QuickJS(runtime: rt, context: ctx, contextData: contextData, nextFunctionId: 1, config: config,
                   guard: guard, account: account)

when defectsJump:
  proc stillHeld(rt: ptr JSRuntime): bool =
    ## Whether anything in `rt`, its context gone, is referenced yet. A Defect
    ## that jumped past a JS_FreeValue leaves a value counted once too often:
    ## never freed early, never freed at all.
    JS_RunGC(rt)
    when defined(frameosEmbedded):
      proc fos_js_still_held(rt: ptr JSRuntime): cint {.importc: "fos_js_still_held",
          header: "fos_qjs_glue.h".}
      fos_js_still_held(rt) != 0
    else:
      var usage: JSMemoryUsage
      JS_ComputeMemoryUsage(rt, addr usage)
      usage.obj_count + usage.shape_count + usage.js_func_count > 0

proc heapBytes*(js: QuickJS): int {.raises: [], gcsafe.}

proc freeRuntime(js: var QuickJS) =
  ## JS_FreeRuntime, but for one a caught Defect left values in
  ## (defect_guard.nim): QuickJS asserts that there are none, which on the
  ## ESP32 is a panic, so what is left of it stays behind, off the scene's
  ## budget, as `abandon` leaves a whole one.
  when defectsJump:
    if defectsCaught > 0 and stillHeld(js.runtime):
      let budget = js.config.heapBudget
      if budget != nil:
        let held = js.heapBytes().csize_t
        budget.usedBytes = if budget.usedBytes > held: budget.usedBytes - held else: 0
      js.account = nil # read by the allocator, should anything call it
      js.runtime = nil
      return
  JS_FreeRuntime(js.runtime)
  js.runtime = nil

proc close*(js: var QuickJS) =
  ## Clean up QuickJS instance with proper sequence to avoid memory issues
  if js.context != nil and js.runtime != nil:
    # Clear context opaque data first to avoid circular references
    JS_SetContextOpaque(js.context, nil)

    # Drop the interrupt handler before the guard it points at goes away:
    # JS_FreeRuntime below still runs finalizers and pending jobs.
    JS_SetInterruptHandler(js.runtime, nil, nil)

    when quickjsLibc:
      # Process the std event loop to complete any pending operations
      # This is critical when modules have been evaluated
      if js.config.enableStdHandlers:
        js_std_loop(js.context)

      # Free std handlers BEFORE freeing context (same as qjs.c)
      if js.config.enableStdHandlers:
        js_std_free_handlers(js.runtime)

    # Free context and runtime in proper order
    JS_FreeContext(js.context)
    js.context = nil

    js.freeRuntime()

  # Free Nim-side data last
  if js.contextData != nil:
    # BurritoContextData is raw memory (alloc0/dealloc), but it holds a Nim
    # Table whose payload is heap-allocated. dealloc frees the struct without
    # running that field's destructor, so every close() used to leak the
    # function registry's seq. Reset it first, while it is still typed.
    reset(js.contextData.functions)
    dealloc(js.contextData)
    js.contextData = nil

  if js.guard != nil:
    dealloc(js.guard)
    js.guard = nil

  # After JS_FreeRuntime, whose last free (the runtime's own block) reads it.
  if js.account != nil:
    dealloc(js.account)
    js.account = nil

proc newContextIn*(js: QuickJS): QuickJS =
  ## Another context in `js`'s runtime: a realm with globals and built-ins of
  ## its own (what one scene's code changes there, another's never sees),
  ## sharing the runtime's heap, budget and interrupt guard. About a quarter
  ## of a runtime's memory. Closed with `closeContext`, never `close`.
  let ctx = JS_NewContext(js.runtime)
  if ctx == nil:
    failJs("Failed to create QuickJS context")
  let contextData = cast[ptr BurritoContextData](alloc0(sizeof(BurritoContextData)))
  contextData.functions = initTable[int32, NimFunctionEntry]()
  contextData.context = ctx
  contextData.guard = js.guard
  JS_SetContextOpaque(ctx, contextData)
  QuickJS(runtime: js.runtime, context: ctx, contextData: contextData, nextFunctionId: 1,
    config: js.config, guard: js.guard, account: js.account)

proc closeContext*(js: var QuickJS) =
  ## A context `newContextIn` made, freed; its runtime stays as it is.
  if js.context != nil:
    JS_SetContextOpaque(js.context, nil)
    JS_FreeContext(js.context)
  if js.contextData != nil:
    reset(js.contextData.functions)
    dealloc(js.contextData)
  js = QuickJS()

proc applyLimits*(js: var QuickJS, config: QuickJSConfig) =
  ## A runtime's ceilings changed in place (frame.json's `js`), for a runtime
  ## that outlives the scenes it was made for. The heap budget is the same
  ## record whose limit its owner updates.
  if config.memoryLimitBytes > 0:
    JS_SetMemoryLimit(js.runtime, config.memoryLimitBytes.csize_t)
  if config.maxStackSizeBytes > 0:
    JS_SetMaxStackSize(js.runtime, config.maxStackSizeBytes.csize_t)
  if js.guard != nil:
    js.guard.defaultBudgetMs = config.executionTimeoutMs
  js.config = config

proc heapBytes*(js: QuickJS): int {.raises: [], gcsafe.} =
  ## The bytes this interpreter's heap holds, by QuickJS's own accounting
  ## (malloc_size). The ESP32's account holds the same count; elsewhere it is
  ## a walk of the heap: not for every frame.
  if js.runtime == nil:
    return 0
  when defined(frameosEmbedded):
    if js.account == nil:
      return 0
    js.account.bytes.int
  else:
    var usage: JSMemoryUsage
    JS_ComputeMemoryUsage(js.runtime, addr usage)
    max(0, usage.malloc_size.int)

proc holdCollections*(js: QuickJS, under: int): csize_t =
  ## No collection in this runtime until releaseCollections: for code that
  ## allocates what stays (a module's compile), where a pass walks the whole
  ## heap and frees nothing. Answers the threshold it found, for the
  ## release, or 0 when it holds nothing: only a heap of less than `under`
  ## bytes, and only on an ESP32, where the heap's size and the threshold
  ## are a read each (elsewhere a pass is microseconds).
  when defined(frameosEmbedded):
    proc fos_js_gc_threshold(rt: ptr JSRuntime): csize_t {.importc: "fos_js_gc_threshold",
        header: "fos_qjs_glue.h".}
    if js.runtime != nil and js.account != nil and js.account.bytes < under.csize_t:
      result = fos_js_gc_threshold(js.runtime)
      if result == high(csize_t):
        # A hold nothing released (an abort jumped out of the compile).
        result = 256 * 1024
      JS_SetGCThreshold(js.runtime, high(csize_t))

proc releaseCollections*(js: QuickJS, was: csize_t) =
  ## After holdCollections answered `was`: the threshold as it was, or what
  ## a pass now would leave where the heap has outgrown that (QuickJS's own
  ## rule, half again what the heap holds), without the pass. Never lower
  ## than it was: a threshold an earlier pass raised stays.
  if was > 0 and js.account != nil:
    let held = js.account.bytes
    JS_SetGCThreshold(js.runtime, max(was, held + held shr 1))

proc abandon*(js: var QuickJS): int {.discardable.} =
  ## Let go of an interpreter that an out-of-memory abort jumped out of
  ## mid-call, without freeing it; returns the bytes it still holds.
  ##
  ## The abort is a longjmp (frameos_nim_glue.c), so QuickJS never unwound:
  ## the runtime still points at a stack frame that no longer exists, and
  ## every value that frame held is still referenced. Running it again walks
  ## that frame on the next thrown error, and JS_FreeRuntime asserts that
  ## nothing is referenced any more, which on the ESP32 is a panic. So it is
  ## leaked on purpose: until the next reboot the memory is gone either way.
  ## Its bytes come off the scene's heap budget, which they no longer serve.
  if js.runtime == nil:
    return 0
  result = js.heapBytes()
  let budget = js.config.heapBudget
  if budget != nil:
    let held = result.csize_t
    budget.usedBytes = if budget.usedBytes > held: budget.usedBytes - held else: 0
  # Nothing reads these again, but neither points at freed memory.
  JS_SetInterruptHandler(js.runtime, nil, nil)
  if js.context != nil:
    JS_SetContextOpaque(js.context, nil)
  if js.contextData != nil:
    reset(js.contextData.functions)
    dealloc(js.contextData)
  if js.guard != nil:
    dealloc(js.guard)
  js = QuickJS()

proc compactJs*(source: string): string {.compileTime.} =
  ## A prelude as it is stored in the binary: every line trimmed, blank lines
  ## and whole-line `//` comments dropped (on the ESP32 the indentation alone
  ## was a KB of flash). Lines are never joined, so semicolon insertion reads
  ## the code as written. That holds only where no string runs across lines,
  ## which is checked: no template literal, no backslash at a line's end.
  for line in source.splitLines():
    let code = line.strip()
    if code.len == 0 or code.startsWith("//"):
      continue
    doAssert not code.endsWith("\\"), "compactJs: a string continues past " & code
    doAssert '`' notin code, "compactJs: a template literal can run across lines"
    result.add(code)
    result.add('\n')

proc eval*(js: QuickJS, code: string, filename: string = "<eval>", flags: cint = 0): string =
  ## Evaluate JavaScript code and return result as string. `flags` adds
  ## JS_EVAL_FLAG_* bits (quicktsFlagsFor for TypeScript / JSX sources).
  withDeadline(js):
    let val = JS_Eval(js.context, code.cstring, code.len.csize_t, filename.cstring,
                      (JS_EVAL_TYPE_GLOBAL or flags).cint)
    defer: JS_FreeValue(js.context, val)

    if JS_IsException(val) != 0:
      let exception = JS_GetException(js.context)
      defer: JS_FreeValue(js.context, exception)
      let errorMsg = toNimString(js.context, exception)
      js.raiseIfDeadlineTripped()
      failJs("Evaluation failed: " & describeJsError(errorMsg))

    result = toNimString(js.context, val)

proc evalWithGlobals*(js: QuickJS, code: string, globals: Table[string, string] = initTable[string, string]()): string =
  ## Evaluate JavaScript code with some global variables set as strings
  # Set global variables as strings
  for key, value in globals:
    let jsVal = JS_NewStringLen(js.context, value.cstring, value.len.csize_t)
    let globalObj = JS_GetGlobalObject(js.context)
    discard JS_DefinePropertyValueStr(js.context, globalObj, key.cstring, jsVal,
                                     JS_PROP_WRITABLE or JS_PROP_CONFIGURABLE)
    JS_FreeValue(js.context, globalObj)

  # Evaluate the code
  return js.eval(code)

proc setJSFunction*(js: QuickJS, name: string, value: string) =
  ## Set a JavaScript function as a string in the global scope
  let code = name & " = " & value
  discard js.eval(code)

proc evalModule*(js: QuickJS, code: string, filename: string = "<module>"): string =
  ## Evaluate JavaScript code as a module (enables import/export syntax)
  ## This is useful when using std/os modules with ES6 import syntax
  ##
  ## Note: ES6 modules return undefined by specification.
  ## IMPORTANT: Due to QuickJS internals, using modules with std library
  ## imports may cause issues during cleanup. Consider using regular eval()
  ## for simple scripts.
  withDeadline(js):
    var val = JS_Eval(js.context, code.cstring, code.len.csize_t, filename.cstring, JS_EVAL_TYPE_MODULE)

    # Check if evaluation failed
    if JS_IsException(val) != 0:
      let exception = JS_GetException(js.context)
      defer: JS_FreeValue(js.context, exception)
      let errorMsg = toNimString(js.context, exception)
      JS_FreeValue(js.context, val)
      js.raiseIfDeadlineTripped()
      failJs("Module evaluation failed: " & describeJsError(errorMsg))

    # Modules return promises, but we just return a string representation
    # Using js_std_await here causes reference counting issues on cleanup
    result = toNimString(js.context, val)
    JS_FreeValue(js.context, val)

  # Run the event loop to execute the module
  when quickjsLibc:
    if js.config.enableStdHandlers:
      js_std_loop(js.context)

proc moduleDefOf*(compiled: JSValue): ptr JSModuleDef =
  ## The module definition behind a value returned by a
  ## `JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY` eval, or nil when the
  ## value is not a module. The definition is owned by the context's loaded
  ## module list, so the caller may JS_FreeValue the value and keep the pointer.
  var moduleDef: ptr JSModuleDef = nil
  {.emit: """
  if (JS_VALUE_GET_TAG(`compiled`) == JS_TAG_MODULE) {
    `moduleDef` = JS_VALUE_GET_PTR(`compiled`);
  }
  """.}
  moduleDef

template compileStack*(ctx: ptr JSContext, parse: untyped): untyped =
  ## `parse`, a JS_Eval that compiles scene code, with the room on the stack a
  ## compile may have: more on an ESP32 than running code has (fos_qjs_glue.c),
  ## which leaves some for the natives it calls. JSX nested deep took 12 KB
  ## there, and a scene in a layout starts 8 KB down.
  when defined(frameosEmbedded):
    proc fos_js_stack_for(rt: ptr JSRuntime, deep: bool) {.importc: "fos_js_stack_for", header: "fos_qjs_glue.h".}
    let rt = JS_GetRuntime(ctx)
    fos_js_stack_for(rt, true)
    let parsed = parse
    fos_js_stack_for(rt, false)
    parsed
  else:
    parse

proc compileModule*(ctx: ptr JSContext, code: string, filename: string, flags: cint = 0): ptr JSModuleDef =
  ## Compile `code` as an ES module named `filename` without running it — the
  ## shape a module loader callback returns. On a syntax error the exception
  ## is left pending on the context and nil comes back, which is exactly what
  ## QuickJS expects from a loader.
  let compiled = JS_Eval(ctx, code.cstring, code.len.csize_t, filename.cstring,
                         (JS_EVAL_TYPE_MODULE or JS_EVAL_FLAG_COMPILE_ONLY or flags).cint)
  if JS_IsException(compiled) != 0:
    return nil
  result = moduleDefOf(compiled)
  # The module is already referenced from the loaded-modules list.
  JS_FreeValue(ctx, compiled)

proc setModuleLoader*(js: QuickJS,
    loader: proc(ctx: ptr JSContext, moduleName: cstring, opaque: pointer): ptr JSModuleDef {.cdecl.},
    normalize: proc(ctx: ptr JSContext, baseName: cstring, name: cstring,
                    opaque: pointer): cstring {.cdecl.} = nil,
    opaque: pointer = nil) =
  ## Install the callbacks behind `import`. QuickJS first asks `normalize` to
  ## turn a specifier into the module's canonical name (with nil it applies
  ## its own rule: `./` and `../` relative to the importing module, anything
  ## else untouched), looks that name up among loaded modules, and only then
  ## calls `loader` for a name it has not seen. `normalize` must return a
  ## js_strdup'd string; QuickJS frees it.
  JS_SetModuleLoaderFunc(js.runtime, cast[pointer](normalize), cast[pointer](loader), opaque)

proc namespaceOfModule(js: QuickJS, compiled: JSValue, filename: string): JSValue

proc evalModuleNamespace*(js: QuickJS, code: string, filename: string = "<module>", flags: cint = 0): JSValue =
  ## Evaluate `code` as a real ES module and return its namespace object —
  ## the thing that carries its `export`s.
  ##
  ## FrameOS used to rewrite the module into CommonJS first and, before that,
  ## transpile TypeScript out of it in Nim. Both are gone: the bundled QuickJS
  ## is quickts, which parses `.ts`/`.tsx` itself when `flags` says so, and it
  ## always understood the module form.
  ##
  ## The caller owns the returned value and must JS_FreeValue it.
  let ctx = js.context
  let compiled = compileStack(ctx, JS_Eval(ctx, code.cstring, code.len.csize_t, filename.cstring,
    (JS_EVAL_TYPE_MODULE or JS_EVAL_FLAG_COMPILE_ONLY or flags).cint))
  if JS_IsException(compiled) != 0:
    let exception = JS_GetException(ctx)
    defer: JS_FreeValue(ctx, exception)
    let errorMsg = toNimString(ctx, exception)
    JS_FreeValue(ctx, compiled)
    failJs(describeJsError(errorMsg))

  result = js.namespaceOfModule(compiled, filename)

proc namespaceOfModule(js: QuickJS, compiled: JSValue, filename: string): JSValue =
  ## A module compiled or read from bytecode, run, and its namespace: what
  ## `evalModuleNamespace` and `evalModuleNamespaceBytecode` share. Takes
  ## `compiled`.
  let ctx = js.context
  let moduleDef = moduleDefOf(compiled)
  if moduleDef == nil:
    JS_FreeValue(ctx, compiled)
    failJs("Compiled source is not a module: " & filename)

  # JS_EvalFunction consumes `compiled`, so the module def pointer taken above
  # is what keeps the module reachable afterwards. Module top level is real
  # execution — an app that loops there hangs the render thread just as surely
  # as one that loops inside render().
  withDeadline(js):
    let evaluated = JS_EvalFunction(ctx, compiled)
    if JS_IsException(evaluated) != 0:
      let exception = JS_GetException(ctx)
      defer: JS_FreeValue(ctx, exception)
      let errorMsg = toNimString(ctx, exception)
      JS_FreeValue(ctx, evaluated)
      js.raiseIfDeadlineTripped()
      failJs(describeJsError(errorMsg))
    JS_FreeValue(ctx, evaluated)

  result = JS_GetModuleNamespace(ctx, moduleDef)
  if JS_IsException(result) != 0:
    let exception = JS_GetException(ctx)
    defer: JS_FreeValue(ctx, exception)
    let errorMsg = toNimString(ctx, exception)
    JS_FreeValue(ctx, result)
    failJs(describeJsError(errorMsg))

proc evalModuleNamespaceBytecode*(js: QuickJS, bytecode: openArray[byte], filename: string): JSValue =
  ## `evalModuleNamespace` for a module compiled ahead of time
  ## (tools/prelude_bytecode.nim writes the system apps', docs/system-apps.md):
  ## read, its imports resolved, run, and its namespace. The caller owns the
  ## value.
  let ctx = js.context
  let obj = JS_ReadObject(ctx, cast[ptr uint8](unsafeAddr bytecode[0]), bytecode.len.csize_t, JS_READ_OBJ_BYTECODE)
  if JS_IsException(obj) != 0:
    let exception = JS_GetException(ctx)
    defer: JS_FreeValue(ctx, exception)
    failJs(describeJsError(toNimString(ctx, exception)))
  var resolved: cint = -1
  {.emit: """
  if (JS_VALUE_GET_TAG(`obj`) == JS_TAG_MODULE) `resolved` = JS_ResolveModule(`ctx`, `obj`);
  """.}
  if resolved < 0:
    JS_FreeValue(ctx, obj)
    let exception = JS_GetException(ctx)
    defer: JS_FreeValue(ctx, exception)
    failJs("Not a module, or its imports did not resolve: " & filename)
  js.namespaceOfModule(obj, filename)

proc compileToBytecode*(js: QuickJS, code: string, filename: string = "<input>", isModule: bool = false): seq[byte] =
  ## Compile JavaScript code to bytecode format
  ## Returns a `byte` value containing the compiled bytecode
  ##
  ## The bytecode can be saved and later executed with evalBytecode
  ## Note: The bytecode format is tied to the QuickJS version

  # Auto-detect module if not explicitly specified (like qjsc does)
  let isModuleCode = if isModule:
    true
  else:
    # Check for module syntax (simplified detection)
    code.contains("import ") or code.contains("export ")

  var evalFlags = JS_EVAL_FLAG_COMPILE_ONLY
  if isModuleCode:
    evalFlags = evalFlags or JS_EVAL_TYPE_MODULE
  else:
    evalFlags = evalFlags or JS_EVAL_TYPE_GLOBAL

  let compiled = JS_Eval(js.context, code.cstring, code.len.csize_t, filename.cstring, evalFlags.cint)

  if JS_IsException(compiled) != 0:
    let exception = JS_GetException(js.context)
    defer: JS_FreeValue(js.context, exception)
    let errorMsg = toNimString(js.context, exception)
    JS_FreeValue(js.context, compiled)
    failJs("Compilation failed: " & errorMsg)

  # Serialize to bytecode
  var size: csize_t
  let buf = JS_WriteObject(js.context, addr size, compiled, JS_WRITE_OBJ_BYTECODE)
  JS_FreeValue(js.context, compiled)

  if buf.isNil:
    failJs("Failed to serialize bytecode")

  # Copy to Nim seq
  result = newSeq[byte](size)
  copyMem(addr result[0], buf, size)

  # Free the buffer allocated by JS_WriteObject
  {.emit: """js_free(`js`->context, `buf`);""".}

proc loadBytecodeModule*(js: QuickJS, bytecode: openArray[byte]): ptr JSModuleDef =
  ## Load a module from bytecode without executing it
  ## Returns the module definition that can be used with JS_GetModuleNamespace
  let obj = JS_ReadObject(js.context, cast[ptr uint8](unsafeAddr bytecode[0]), bytecode.len.csize_t, JS_READ_OBJ_BYTECODE)

  if JS_IsException(obj) != 0:
    let exception = JS_GetException(js.context)
    defer: JS_FreeValue(js.context, exception)
    let errorMsg = toNimString(js.context, exception)
    JS_FreeValue(js.context, obj)
    failJs("Failed to load bytecode: " & errorMsg)

  # Extract module definition pointer
  {.emit: """
  if (JS_VALUE_GET_TAG(`obj`) == JS_TAG_MODULE) {
    JSModuleDef *m = JS_VALUE_GET_PTR(`obj`);
    JS_FreeValue(`js`->context, `obj`);
    `result` = m;
  } else {
    JS_FreeValue(`js`->context, `obj`);
    `result` = NULL;
  }
  """.}

  if result.isNil:
    failJs("Bytecode does not contain a module")

proc evalBytecode*(js: QuickJS, bytecode: openArray[byte], loadOnly: bool = false): string =
  ## Evaluate JavaScript bytecode - works with any bytecode (qjsc or compileToBytecode)
  ##
  ## Parameters:
  ## - bytecode: The compiled bytecode to execute
  ## - loadOnly: If true, load but don't execute (for module dependencies)
  ##
  ## This automatically detects the bytecode type and handles it appropriately.
  ## Works with both std/os libraries (configWithBothLibs) and isolated mode (defaultConfig).
  ## Returns the result as a string, or empty string for void operations.
  if bytecode.len == 0:
    failValue("Empty bytecode")

  when quickjsLibc:
    # First, check if this is qjsc-compiled bytecode (larger, complex bytecode)
    # vs. simple compiled values from compileToBytecode
    let shouldUseStdEval = js.config.enableStdHandlers and bytecode.len > 100

    if shouldUseStdEval:
      # Use js_std_eval_binary for qjsc-compiled bytecode (REPL, complex modules)
      let flags = if loadOnly: 1'i32 else: 0'i32
      js_std_eval_binary(js.context, cast[ptr uint8](unsafeAddr bytecode[0]), bytecode.len.csize_t, flags)
      return "" # js_std_eval_binary doesn't return values

  # Fallback to lower-level execution for isolated/minimal contexts
  let obj = JS_ReadObject(js.context, cast[ptr uint8](unsafeAddr bytecode[0]), bytecode.len.csize_t, JS_READ_OBJ_BYTECODE)

  if JS_IsException(obj) != 0:
    let exception = JS_GetException(js.context)
    defer: JS_FreeValue(js.context, exception)
    let errorMsg = toNimString(js.context, exception)
    JS_FreeValue(js.context, obj)
    failJs("Failed to load bytecode: " & errorMsg)

  # Execute the bytecode object
  var evalResult: JSValue
  {.emit: """
  if (JS_VALUE_GET_TAG(`obj`) == JS_TAG_MODULE) {
    if (JS_ResolveModule(`js`->context, `obj`) < 0) {
      `evalResult` = JS_EXCEPTION;
    } else {
      `evalResult` = JS_EvalFunction(`js`->context, `obj`);
    }
  } else if (JS_VALUE_GET_TAG(`obj`) == JS_TAG_FUNCTION_BYTECODE) {
    `evalResult` = JS_EvalFunction(`js`->context, `obj`);
  } else {
    // For simple values, just return them
    `evalResult` = `obj`;
  }
  // JS_EvalFunction takes the object (it frees it on every branch, success
  // or exception), and the plain-value branch hands it on as the result:
  // nothing below may free it again. It did (2026-11-07), a double free on
  // the first bytecode load.
  `obj` = JS_UNDEFINED;
  """.}

  if JS_IsException(evalResult) != 0:
    let exception = JS_GetException(js.context)
    defer: JS_FreeValue(js.context, exception)
    let errorMsg = toNimString(js.context, exception)
    JS_FreeValue(js.context, obj)
    JS_FreeValue(js.context, evalResult)
    failJs("Bytecode execution failed: " & errorMsg)

  let resultStr = toNimString(js.context, evalResult)
  JS_FreeValue(js.context, obj)
  JS_FreeValue(js.context, evalResult)

  return resultStr

proc evalBytecodeModule*(js: QuickJS, bytecode: openArray[byte]): string =
  ## Evaluate JavaScript module bytecode
  ## The bytecode is executed immediately (equivalent to evalBytecode with loadOnly=false)
  result = js.evalBytecode(bytecode, loadOnly = false)

proc canUseStdLib*(js: QuickJS): bool =
  ## Check if std module is available in this QuickJS instance
  js.config.includeStdLib

proc canUseOsLib*(js: QuickJS): bool =
  ## Check if os module is available in this QuickJS instance
  js.config.includeOsLib

# Native C function registration methods
proc registerFunction*(js: var QuickJS, name: string, nimFunc: NimFunction0) =
  ## Register a Nim function with no arguments to be callable from JavaScript
  ##
  ## Note: Since this function takes no arguments, no JSValue memory management is required.
  let functionId = js.nextFunctionId
  js.nextFunctionId += 1

  js.contextData.functions[functionId] = NimFunctionEntry(kind: nimFunc0, func0: nimFunc)

  let jsFunc = JS_NewCFunctionMagic(js.context, cast[JSCFunctionMagic](nimFunctionTrampoline),
                                   name.cstring, 0, JS_CFUNC_generic_magic, functionId)
  let globalObj = JS_GetGlobalObject(js.context)
  discard JS_DefinePropertyValueStr(js.context, globalObj, name.cstring, jsFunc,
                                   JS_PROP_WRITABLE or JS_PROP_CONFIGURABLE)
  JS_FreeValue(js.context, globalObj)

proc registerFunction*(js: var QuickJS, name: string, nimFunc: NimFunction1) =
  ## Register a Nim function with one argument to be callable from JavaScript
  ##
  ## AUTOMATIC MEMORY MANAGEMENT: The JSValue argument is automatically freed
  ## by the trampoline - you don't need to call JS_FreeValue manually!
  let functionId = js.nextFunctionId
  js.nextFunctionId += 1

  js.contextData.functions[functionId] = NimFunctionEntry(kind: nimFunc1, func1: nimFunc)

  let jsFunc = JS_NewCFunctionMagic(js.context, cast[JSCFunctionMagic](nimFunctionTrampoline),
                                   name.cstring, 1, JS_CFUNC_generic_magic, functionId)
  let globalObj = JS_GetGlobalObject(js.context)
  discard JS_DefinePropertyValueStr(js.context, globalObj, name.cstring, jsFunc,
                                   JS_PROP_WRITABLE or JS_PROP_CONFIGURABLE)
  JS_FreeValue(js.context, globalObj)

proc registerFunction*(js: var QuickJS, name: string, nimFunc: NimFunction2) =
  ## Register a Nim function with two arguments to be callable from JavaScript
  ##
  ## AUTOMATIC MEMORY MANAGEMENT: The JSValue arguments are automatically freed
  ## by the trampoline - you don't need to call JS_FreeValue manually!
  let functionId = js.nextFunctionId
  js.nextFunctionId += 1

  js.contextData.functions[functionId] = NimFunctionEntry(kind: nimFunc2, func2: nimFunc)

  let jsFunc = JS_NewCFunctionMagic(js.context, cast[JSCFunctionMagic](nimFunctionTrampoline),
                                   name.cstring, 2, JS_CFUNC_generic_magic, functionId)
  let globalObj = JS_GetGlobalObject(js.context)
  discard JS_DefinePropertyValueStr(js.context, globalObj, name.cstring, jsFunc,
                                   JS_PROP_WRITABLE or JS_PROP_CONFIGURABLE)
  JS_FreeValue(js.context, globalObj)

proc registerBound*(js: var QuickJS, nimFunc: NimFunction2) =
  ## The two-argument Nim function this context's bound functions call
  ## (newBoundFunction). No global names it.
  js.contextData.boundId = js.nextFunctionId
  js.nextFunctionId += 1
  js.contextData.functions[js.contextData.boundId] = NimFunctionEntry(kind: nimFunc2, func2: nimFunc)

proc registerFunction*(js: var QuickJS, name: string, nimFunc: NimFunction3) =
  ## Register a Nim function with three arguments to be callable from JavaScript
  ##
  ## AUTOMATIC MEMORY MANAGEMENT: The JSValue arguments are automatically freed
  ## by the trampoline - you don't need to call JS_FreeValue manually!
  let functionId = js.nextFunctionId
  js.nextFunctionId += 1

  js.contextData.functions[functionId] = NimFunctionEntry(kind: nimFunc3, func3: nimFunc)

  let jsFunc = JS_NewCFunctionMagic(js.context, cast[JSCFunctionMagic](nimFunctionTrampoline),
                                   name.cstring, 3, JS_CFUNC_generic_magic, functionId)
  let globalObj = JS_GetGlobalObject(js.context)
  discard JS_DefinePropertyValueStr(js.context, globalObj, name.cstring, jsFunc,
                                   JS_PROP_WRITABLE or JS_PROP_CONFIGURABLE)
  JS_FreeValue(js.context, globalObj)

proc registerFunction*(js: var QuickJS, name: string, nimFunc: NimFunctionVariadic) =
  ## Register a Nim function with variadic arguments to be callable from JavaScript
  ##
  ## AUTOMATIC MEMORY MANAGEMENT: The JSValue arguments in the args sequence are
  ## automatically freed by the trampoline - you don't need to call JS_FreeValue manually!
  let functionId = js.nextFunctionId
  js.nextFunctionId += 1

  js.contextData.functions[functionId] = NimFunctionEntry(kind: nimFuncVar, funcVar: nimFunc)

  let jsFunc = JS_NewCFunctionMagic(js.context, cast[JSCFunctionMagic](nimFunctionTrampoline),
                                   name.cstring, -1, JS_CFUNC_generic_magic, functionId)
  let globalObj = JS_GetGlobalObject(js.context)
  discard JS_DefinePropertyValueStr(js.context, globalObj, name.cstring, jsFunc,
                                   JS_PROP_WRITABLE or JS_PROP_CONFIGURABLE)
  JS_FreeValue(js.context, globalObj)

proc runPendingJobs*(js: QuickJS) =
  ## Execute all pending JavaScript jobs (promises, async operations)
  ## This is needed after loading modules or running async code
  ## Promise callbacks are ordinary script, and one that never settles would
  ## spin here forever, so the same budget applies.
  withDeadline(js):
    var pctx: ptr JSContext = nil
    while JS_ExecutePendingJob(js.runtime, addr pctx) > 0:
      if js.deadlineTripped():
        break

proc processStdLoop*(js: QuickJS) =
  ## Process the QuickJS standard event loop once
  ## This handles timers, I/O, and other async operations
  ## Note: Only available when enableStdHandlers is true
  when quickjsLibc:
    if js.config.enableStdHandlers:
      js_std_loop(js.context)
