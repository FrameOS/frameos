## The scenes a page loaded into a runtime with no storage (the browser
## preview, a plane's render), kept as the text it sent: this runtime's
## stand-in for a board's flash.
##
## A board keeps each scene in a file of its own and reads one when an app of
## it starts (embedded_runtime.nim). The preview used to keep the whole
## payload as a string and hand all of it to every app that started: with a
## board's memory ceiling set (tools/wasm/fos_wasm_mem.c), a frame's whole
## scene set was charged to it once at rest, again by the code editor's host,
## and a third time at each start, and a board with 2.5 MB for its scenes ran
## out on 2 MB of scenes it never holds in memory (found 2026-12-17, the
## 13.3" E1004 turned on its side with 45 scenes: every failure was one
## request the size of the payload).
##
## So the text is kept outside the Nim heap, which is what the ceiling counts,
## and a reader gets one scene's own text, as a board reads one slot file.

import std/tables

import frameos/types
import frameos/interpreter

proc c_malloc(size: csize_t): pointer {.importc: "malloc", header: "<stdlib.h>".}
proc c_free(p: pointer) {.importc: "free", header: "<stdlib.h>".}

type
  Span = tuple[at, len: int]

var
  flash: ptr UncheckedArray[char] ## the payload, as sent
  flashLen: int
  spans: Table[string, Span]      ## each scene's object in it, by id

proc skipSpace(text: ptr UncheckedArray[char]; len: int; i: var int) =
  while i < len and text[i] in {' ', '\t', '\r', '\n'}:
    inc i

proc skipValue(text: ptr UncheckedArray[char]; len: int; i: var int) =
  ## Past one JSON value: its end is where its brackets close outside any
  ## string, or for a bare word or number the next comma or bracket.
  var depth = 0
  while i < len:
    case text[i]
    of '"':
      inc i
      while i < len and text[i] != '"':
        if text[i] == '\\':
          inc i
        inc i
    of '{', '[':
      inc depth
    of '}', ']':
      if depth == 0:
        return
      dec depth
      if depth == 0:
        inc i
        return
    of ',':
      if depth == 0:
        return
    else:
      discard
    inc i

proc previewScenesKeep*(payload: cstring): seq[FrameSceneInput] =
  ## Takes a page's scenes (a JSON list) and answers them parsed, their apps'
  ## files left in the text (sfHost). Anything but a list is refused, as the
  ## list reader refuses it; a scene that does not parse refuses the payload.
  let len = if payload.isNil: 0 else: payload.len
  let text = cast[ptr UncheckedArray[char]](c_malloc(csize_t(max(1, len))))
  if text.isNil:
    raise newException(ValueError, "no memory for the scenes")
  if len > 0:
    copyMem(text, payload, len)
  var
    found: Table[string, Span]
    i = 0
  try:
    skipSpace(text, len, i)
    if i >= len or text[i] != '[':
      raise newException(ValueError, "Expected [ at offset " & $i)
    inc i
    while true:
      skipSpace(text, len, i)
      if i >= len or text[i] == ']':
        break
      if text[i] == ',':
        inc i
        continue
      let at = i
      skipValue(text, len, i)
      if i == at: # a bracket nothing opened: not a value, and not the list's end
        inc i
        continue
      if text[at] != '{':
        continue
      # One scene at a time is ever a string: what a board holds of a slot
      # file while it reads it.
      var scene = newString(i - at)
      copyMem(addr scene[0], addr text[at], i - at)
      for input in parseInterpretedSceneInput(scene, SceneFiles(kind: sfHost)):
        found[input.id.string] = (at, i - at)
        result.add(input)
  except CatchableError:
    c_free(text)
    raise
  if not flash.isNil:
    c_free(flash)
  flash = text
  flashLen = len
  spans = found

proc previewSceneText*(sceneId: string): string =
  ## One scene as the page sent it; "" for a scene it did not send.
  let span = spans.getOrDefault(sceneId, (0, 0))
  if span.len <= 0 or flash.isNil or span.at + span.len > flashLen:
    return ""
  result = newString(span.len)
  copyMem(addr result[0], addr flash[span.at], span.len)
