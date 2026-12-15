## What can drive this frame from the room it stands in, published by the host
## once the drivers are up so the status screen can name the sources without
## importing the driver layer.
##
## The scene that prints this (`system/index`) is compiled for the wasm
## preview and the ESP32 too, where `drivers/drivers` does not exist, so the
## dependency has to point this way: the host registers, the scene reads.

import std/[locks, strutils]

var inputSourcesLock: Lock
initLock(inputSourcesLock)
var inputSources: seq[string] = @[]

proc noteInputSource*(name: string) {.gcsafe.} =
  ## Register a driver that can deliver input events. Idempotent, so a
  ## re-init after a config reload does not double up the list.
  {.cast(gcsafe).}:
    withLock inputSourcesLock:
      if name.len > 0 and name notin inputSources:
        inputSources.add(name)

proc inputSourceNames*(): seq[string] {.gcsafe.} =
  ## A copy, never the shared seq: callers read this from the render thread.
  {.cast(gcsafe).}:
    withLock inputSourcesLock:
      result = inputSources

proc listsPointer*(devices: string): bool =
  ## Whether a /proc/bus/input/devices names something that points: a mouse, a
  ## touchpad or a touch screen, which are the ones the kernel hangs a
  ## `mouseN` handler on (a keyboard, HDMI's CEC and a headphone jack have none).
  for line in devices.splitLines():
    if line.startsWith("H: Handlers="):
      for handler in line["H: Handlers=".len .. ^1].splitWhitespace():
        if handler.len > 5 and handler.startsWith("mouse") and handler[5] in {'0'..'9'}:
          return true

proc pointerAttached*(): bool =
  ## Whether somebody at this frame can point at its screen now: Linux only,
  ## false anywhere else. A file read; a mouse plugged in later shows at the
  ## next one. An Android frame's glass is its app's, which hands over every
  ## touch, and an app may not read that file.
  when defined(android):
    return true
  elif defined(linux) and not defined(frameosWasm) and not defined(frameosEmbedded):
    try:
      return listsPointer(readFile("/proc/bus/input/devices"))
    except CatchableError:
      discard
  false

proc resetInputSourcesForTest*() =
  withLock inputSourcesLock:
    inputSources = @[]
