## Compiles the two JS preludes, the graph interpreter's files
## (js_runtime/graph, deflated) and the system apps (system/apps.nim, each one
## a module, deflated) to QuickJS bytecode and writes them as
## src/assets/prelude_bytecode.nim, for the firmware image to load instead of
## compiling ~10 KB of JavaScript at every interpreter start
## (~102 ms of a SenseCAP Indicator frame for 6.4 KB of it,
## docs/realtime-rendering.md; ~10x less from bytecode on the host,
## docs/perf-todo.md).
##
##   nim c -r tools/prelude_bytecode.nim        # from frameos/
##
## embedded/esp32/build_nim.sh runs it before the embedded build and passes
## -d:frameosPreludeBytecode. The bytecode is tied to the exact QuickJS the
## device runs: the tool records quickjs/VERSION and a hash of each prelude's
## source, and the consumers refuse a stale module at compile time. It is
## never anything but the firmware's own: QuickJS checks one version byte on
## load and verifies nothing else, so bytecode from outside the signed image
## would be code the frame runs unchecked.

import std/[dynlib, os, sequtils, strutils]
import zippy
import frameos/js_runtime/burrito
import frameos/js_runtime/prelude_checksum
import frameos/js_runtime/app_runtime
import frameos/js_runtime/runtime

const
  FrameosDir = currentSourcePath().parentDir.parentDir
  OutPath = FrameosDir / "src" / "assets" / "prelude_bytecode.nim"

proc withoutUnread(bytes, name: string): string

proc compileGlobal(js: QuickJS, code, filename: string): string =
  ## `code` as a global script, compiled only, serialized with no debug info
  ## (JS_SetStripInfo JS_STRIP_DEBUG: 7.1 KB for the app prelude against
  ## 9.1 KB with line numbers; an error inside the prelude names its function
  ## and no line, which is what the firmware's logs can carry anyway).
  let compiled = JS_Eval(js.context, code.cstring, code.len.csize_t, filename.cstring,
                         (JS_EVAL_TYPE_GLOBAL or JS_EVAL_FLAG_COMPILE_ONLY).cint)
  if JS_IsException(compiled) != 0:
    let exception = JS_GetException(js.context)
    defer: JS_FreeValue(js.context, exception)
    raise newException(JSException, filename & ": " & toNimString(js.context, exception))
  var size: csize_t
  let buf = JS_WriteObject(js.context, addr size, compiled, JS_WRITE_OBJ_BYTECODE.cint)
  JS_FreeValue(js.context, compiled)
  if buf.isNil:
    raise newException(JSException, filename & ": JS_WriteObject failed")
  result = newString(size)
  if size > 0:
    copyMem(addr result[0], buf, size)
  {.emit: """js_free(`js`->context, `buf`);""".}
  result = withoutUnread(result, filename)

{.emit: """/*INCLUDESECTION*/
/* quickjs.c's own list of the atoms every runtime has: the first one after
   them is a script's own first (JS_WriteObject2's first_atom). */
enum {
  FOS_JS_ATOM_NULL,
#define DEF(name, str) FOS_JS_ATOM_ ## name,
#include "quickjs/quickjs-atom.h"
#undef DEF
  FOS_JS_ATOM_END
};
""".}
let firstScriptAtom {.importc: "FOS_JS_ATOM_END", nodecl.}: cint

type BytecodeWalk = object
  data, name: string
  pos: int
  copied: int       ## what of `data` is in `output`
  output: string    ## `data` with the fields nothing reads written as none
  atoms: seq[int]   ## the atoms the fields kept name, as the script numbers them
  codes: seq[string] ## each function's code, which names atoms too

proc blank(w: var BytecodeWalk, start: int) =
  ## The field from `start` to here written as 0: no atom, no scope.
  w.output.add w.data[w.copied ..< start]
  w.output.add '\0'
  w.copied = w.pos

proc fail(w: BytecodeWalk, msg: string) =
  raise newException(ValueError, w.name & ": " & msg & " at byte " & $w.pos)

proc u8(w: var BytecodeWalk): int =
  if w.pos >= w.data.len: w.fail("the bytecode ends early")
  result = ord(w.data[w.pos])
  inc w.pos

proc leb(w: var BytecodeWalk): int =
  var shift = 0
  while true:
    let b = w.u8()
    result = result or ((b and 0x7f) shl shift)
    if b < 0x80: break
    shift += 7

proc skip(w: var BytecodeWalk, n: int) =
  if n < 0 or w.pos + n > w.data.len: w.fail("the bytecode ends early")
  w.pos += n

proc str(w: var BytecodeWalk) =
  let v = w.leb()
  w.skip((v shr 1) shl (v and 1))

proc atom(w: var BytecodeWalk) =
  ## An atom the frame reads: its number doubled, or an integer (odd).
  let v = w.leb()
  if (v and 1) == 0: w.atoms.add v shr 1

proc value(w: var BytecodeWalk) =
  ## One value of JS_WriteObjectRec (quickjs.c, BC_VERSION 5).
  let tag = w.u8()
  case tag
  of 1 .. 4: discard                 # null, undefined, false, true
  of 5: discard w.leb()              # int32 (sleb128)
  of 6: w.skip(8)                    # float64
  of 7: w.str()                      # string
  of 9, 11:                          # array, template object (and its raw)
    for i in 0 ..< w.leb(): w.value()
    if tag == 11: w.value()
  of 10: w.skip(w.leb())             # BigInt, its two's complement bytes
  of 13:                             # a module: a system app's (docs/system-apps.md)
    w.atom()                         # its name
    if w.leb() != 0:
      w.fail("a module that imports: a system app is one file")
    for i in 0 ..< w.leb():          # exports: a local's, or one of an import's
      if w.u8() == 0: discard w.leb()
      else: discard w.leb(); w.atom()
      w.atom()
    for i in 0 ..< w.leb(): discard w.leb() # star exports
    for i in 0 ..< w.leb():          # imports
      discard w.leb(); w.skip(1); w.atom(); discard w.leb()
    w.skip(1)                        # top-level await
    w.value()
  of 12:                             # function bytecode
    let flags = w.u8() or (w.u8() shl 8)
    discard w.u8()                   # js_mode
    w.atom()                         # name
    var counts: array[8, int]
    for c in counts.mitems: c = w.leb()
    let (closureVars, cpool, codeLen) = (counts[5], counts[6], counts[7])
    for i in 0 ..< w.leb():          # locals: name, scope_next, var_ref_idx, flags
      if w.leb() != 0:               # kept only for a direct eval
        w.fail("a function with a direct eval, which reads the scopes left out here")
      # The next variable of its scope: the compiler's and a direct eval's.
      let start = w.pos
      if w.leb() != 0: w.blank(start)
      discard w.leb(); w.skip(1)
    for i in 0 ..< closureVars:      # name, var_idx, flags (u16)
      let start = w.pos
      let name = w.leb()
      let stop = w.pos
      discard w.leb()
      # A variable of the module's own (JS_CLOSURE_MODULE_DECL) is found by
      # its index: its name is for the words of an error alone.
      if name != 0 and (ord(w.data[w.pos]) and 7) == 6:
        let after = w.pos
        w.pos = stop
        w.blank(start)
        w.pos = after
      elif (name and 1) == 0: w.atoms.add name shr 1
      w.skip(2)
    if w.pos + codeLen <= w.data.len: w.codes.add w.data[w.pos ..< w.pos + codeLen]
    w.skip(codeLen)
    if (flags and (1 shl 10)) != 0:  # has_debug: filename, pc2line, source
      w.atom(); w.skip(w.leb()); w.skip(w.leb())
    for i in 0 ..< cpool: w.value()
  else:
    w.fail("tag " & $tag & ", which the firmware's JS_ReadObject refuses " &
      "(embedded/esp32/components/frameos_quickjs/CMakeLists.txt reads what a compiled script holds)")

proc withoutUnread(bytes, name: string): string =
  ## `bytes` without what a script compiled with no debug info still says and
  ## nothing on a frame reads: the scope each local stood in, which only the
  ## compiler and a direct eval follow (a script with one is refused), and the
  ## names of a module's own variables. A name no field or instruction names
  ## any more is written empty: the names after it keep their numbers. An
  ## error about such a variable says "lexical variable is not initialized".
  var w = BytecodeWalk(data: bytes, name: name)
  discard w.u8()
  let count = w.leb()
  var names: seq[string]
  let table = w.pos
  for i in 0 ..< count:
    let start = w.pos
    w.str()
    names.add bytes[start ..< w.pos]
  w.copied = w.pos
  w.value()
  w.output.add bytes[w.copied ..< bytes.len]
  result = bytes[0 ..< table]
  for i, text in names:
    let number = firstScriptAtom.int + i
    # In the code an atom is its number in four bytes, wherever it stands:
    # bytes that happen to look like one keep a name for nothing.
    let inCode = block:
      var found = false
      let wanted = "" & char(number and 255) & char((number shr 8) and 255) & char((number shr 16) and 255) & '\0'
      for code in w.codes:
        if wanted in code: found = true
      found
    result.add if number in w.atoms or inCode: text else: "\0"
  result.add w.output

proc checkFirmwareReads(bytes, name: string) =
  ## The ESP32's QuickJS reads only what a compiled script holds: a
  ## function's bytecode and its pooled constants (the guard the firmware's
  ## copy of quickjs.c gets in components/frameos_quickjs/CMakeLists.txt).
  ## Every blob is walked here, so a QuickJS that one day pools something
  ## else fails this build, not a frame's first scene.
  var w = BytecodeWalk(data: bytes, name: name)
  if w.u8() != 5:
    w.fail("bytecode version " & $ord(bytes[0]) & ": the walk here and the firmware's guard read version 5")
  for i in 0 ..< w.leb(): w.str()   # the atom table
  w.value()
  if w.pos != bytes.len: w.fail("bytes after the script")

proc compileModule(js: QuickJS, code, filename: string): string =
  ## A system app's main file as a module, TypeScript and JSX read, compiled
  ## only, serialized with no debug info.
  let flags = JS_EVAL_TYPE_MODULE or JS_EVAL_FLAG_COMPILE_ONLY or quicktsFlagsFor(filename)
  let compiled = JS_Eval(js.context, code.cstring, code.len.csize_t, filename.cstring, flags.cint)
  if JS_IsException(compiled) != 0:
    let exception = JS_GetException(js.context)
    defer: JS_FreeValue(js.context, exception)
    raise newException(JSException, filename & ": " & toNimString(js.context, exception))
  var size: csize_t
  let buf = JS_WriteObject(js.context, addr size, compiled, JS_WRITE_OBJ_BYTECODE.cint)
  JS_FreeValue(js.context, compiled)
  if buf.isNil:
    raise newException(JSException, filename & ": JS_WriteObject failed")
  result = newString(size)
  if size > 0:
    copyMem(addr result[0], buf, size)
  {.emit: """js_free(`js`->context, `buf`);""".}
  result = withoutUnread(result, filename)

proc zlibDeflated(bytes: string): string =
  ## `bytes` as a raw deflate stream from the host's own zlib at its best
  ## level, "" where there is none to load.
  type Compress2 = proc (dest: pointer, destLen: ptr culong, source: pointer, sourceLen: culong,
    level: cint): cint {.cdecl.}
  for name in ["libz.so.1", "libz.dylib", "libz.so"]:
    let lib = loadLib(name)
    if lib.isNil: continue
    let compress2 = cast[Compress2](lib.symAddr("compress2"))
    if compress2.isNil: continue
    var size = culong(bytes.len + bytes.len div 8 + 64)
    var buffer = newString(size.int)
    if compress2(addr buffer[0], addr size, unsafeAddr bytes[0], culong(bytes.len), 9) == 0 and size > 6:
      return buffer[2 ..< size.int - 4] # without zlib's two bytes of header and its Adler-32

proc deflated(bytes: string): string =
  ## `bytes` as the image holds them: a raw deflate stream, which the ROM's
  ## tinfl reads whoever wrote it (runtime.nim `imageInflated`). zlib's is
  ## 5 % smaller than zippy's on bytecode (26.5 KB against 27.9 KB for the
  ## graph interpreter's files), so the host's zlib writes it where there is
  ## one, and zippy reads back whichever it is before it goes in the image.
  result = compress(bytes, BestCompression, dfDeflate)
  let other = zlibDeflated(bytes)
  if other.len > 0 and other.len < result.len:
    result = other
  doAssert uncompress(result, dfDeflate) == bytes, "a deflated script does not inflate to itself"

const SystemApps = [("sceneSwitcher", "src/system/apps/sceneSwitcher/app.tsx"),
  ("sceneSettings", "src/system/apps/sceneSettings/app.tsx"),
  ("statusScreen", "src/system/apps/statusScreen/app.tsx")]
  ## The system apps (system/apps.nim): each one's name in the module, and its
  ## main file.

proc nimStringLiteral(bytes: string): string =
  ## A Nim string literal of raw bytes, one \xHH per byte: no escaping rules
  ## to get wrong, and Nim reads it back byte for byte.
  result = newStringOfCap(bytes.len * 4 + 2)
  result.add '"'
  for c in bytes:
    result.add "\\x"
    result.add toHex(ord(c), 2)
  result.add '"'

proc main() =
  let version = readFile(FrameosDir / "quickjs" / "VERSION").strip()
  let js = newQuickJS()
  JS_SetStripInfo(js.runtime, JS_STRIP_DEBUG)
  let
    appBytes = js.compileGlobal(appJsPrelude, "frameos-app-prelude.js")
    sceneBytes = js.compileGlobal(sceneContextJsPrelude, "frameos-scene-prelude.js")
  checkFirmwareReads(appBytes, "frameos-app-prelude.js")
  checkFirmwareReads(sceneBytes, "frameos-scene-prelude.js")
  var graphBytes: seq[string]
  for i in 0 ..< GraphFileCount:
    graphBytes.add js.compileGlobal(graphFile(i), "<frameos:graph>")
    checkFirmwareReads(graphBytes[i], "graph file " & $i)
  var text = """# Generated by tools/prelude_bytecode.nim: the JS preludes of
# js_runtime/app_runtime.nim (appJsPrelude) and js_runtime/runtime.nim
# (sceneContextJsPrelude), and the graph interpreter's files and the system
# apps (both deflated), as QuickJS bytecode. Do not edit; rerun the tool
# (embedded/esp32/build_nim.sh does). Loaded only by a build that defines
# frameosPreludeBytecode, which checks the version and the source checksums
# below against what it compiles.

const preludeBytecodeQuickjsVersion* = """ & "\"" & version & "\"" & "\n"
  text.add "const appPreludeSourceChecksum* = " & $preludeChecksum(appJsPrelude) & "'u32\n"
  text.add "const appPreludeBytecode* = " & nimStringLiteral(appBytes) & "\n"
  text.add "const scenePreludeSourceChecksum* = " & $preludeChecksum(sceneContextJsPrelude) & "'u32\n"
  text.add "const scenePreludeBytecode* = " & nimStringLiteral(sceneBytes) & "\n"
  # The graph interpreter's files (js_runtime/js_graph.nim GraphFiles), each
  # deflated by itself, as the first node of a part reads it by itself: half
  # of a script's bytecode is its names and words, and a graph scene's start
  # inflates what it reads with the ROM's tinfl (runtime.nim `imageInflated`).
  # A `let`: a constant array of strings is written out again at each use.
  let graphDeflated = graphBytes.mapIt(deflated(it))
  text.add "const graphSourceChecksums* = ["
  for i in 0 ..< graphBytes.len: text.add (if i > 0: ", " else: "") & $preludeChecksum(graphFile(i)) & "'u32"
  text.add "]\nconst graphBytecodeLengths* = [" & graphBytes.mapIt($it.len).join(", ")
  text.add "]\nlet graphBytecode* = [\n"
  for bytes in graphDeflated: text.add "  " & nimStringLiteral(bytes) & ",\n"
  text.add "]\n"
  var systemNote = ""
  for (name, path) in SystemApps:
    let source = readFile(FrameosDir / path)
    let bytes = js.compileModule(source, path.extractFilename)
    checkFirmwareReads(bytes, path)
    # Deflated: the image's inflate is the ROM's (fos_inflate_image), and a
    # system app's bytecode is half strings (its classes and words).
    let small = deflated(bytes)
    text.add "const " & name & "SourceChecksum* = " & $preludeChecksum(source) & "'u32\n"
    text.add "const " & name & "BytecodeLength* = " & $bytes.len & "\n"
    text.add "const " & name & "Bytecode* = " & nimStringLiteral(small) & "\n"
    systemNote.add "; " & name & " " & $source.len & " B -> " & $bytes.len & " B, deflated " & $small.len & " B"
  createDir(OutPath.parentDir)
  writeFile(OutPath, text)
  echo "prelude bytecode: app ", appJsPrelude.len, " B of source -> ", appBytes.len,
    " B; scene ", sceneContextJsPrelude.len, " B -> ", sceneBytes.len, " B; graph interpreter -> ", graphBytes.mapIt($it.len).join(" + "),
    " B, deflated ", graphDeflated.mapIt($it.len).join(" + "),
    " B; QuickJS ", version,
    systemNote, " -> ", OutPath

main()
