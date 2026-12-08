## One input event a device of the frame made, as values: what the
## dispatcher's input lane carries from a driver (event_loop.nim
## `enqueueInput`) to the input state (input_state.nim `applyInput`) on every
## host, with no JSON on the way (docs/greenfield.md, steps 2.4 and 2.5). A
## Linux driver hands over `DriverInputEvent` (driver_abi.nim); the ESP32's own
## producers (touch, keys, Bluetooth) `fos_input_t`
## (frameos_nim.h, embedded_runtime.nim `fos_nim_send_input_impl`). The scene's
## payload is made from it at delivery, and only when a listener exists.
##
## What an HTTP request, a schedule, a scene or the preview says is JSON: it
## came over a wire or out of a document, and it is read where it lands
## (input_state.nim `applyNamedInput`). Both roads end in the same procs.

import ./events_gen
import ./driver_abi

type
  InputFlag* = enum
    ifPosition ## x, y are a position on the wire (0..PointerWireMax across the panel)
    ifRelative ## x, y are a relative mouse's movement, in counts
    ifStamped  ## `atMs` says when the device saw it (ms on the host's monotonic clock)
    ifRepeat   ## a key held down, typing again
    ifWake     ## the key's down woke the device (an ESP32 from deep sleep)
    ifClaimed  ## the frame took this press for a gesture of its own (a voice hold)
    ifLevel    ## a gpio edge that says its line's level (`level`: 0 down, 1 up)

  InputEvent* = object
    id*: EventId
      ## pointerDown / Move / Up / Cancel, wheel, keyDown / keyUp, gpio,
      ## button.
    flags*: set[InputFlag]
    pointerType*: int8 ## DriverPointerType (the contract's pointer.types order)
    action*: int8
      ## gpio: 0 down, 1 up; button: its place in ButtonActions; -1 none (a
      ## `button` that names none is a press).
    deviceId*: int32 ## a cancel for one device's pointers names it, -1 for all
    pointerId*: int32
    button*, buttons*: int32
    x*, y*: int32
      ## A pointer's position (ifPosition) or movement (ifRelative), a wheel's
      ## notches.
    code*: int32
      ## A key's Linux KEY_* number; a gpio or button key's pin.
    atMs*: int64
    label*: string ## a gpio or button key's label
    role*: string ## the role the board gives a key, "" for its label's default
    trail*: seq[int32]
      ## A move's wire positions that came before it and no scene heard, x, y,
      ## oldest first: a queue coalesced them into it.

proc inputFromDriver*(event: DriverInputEvent): InputEvent =
  ## A Linux driver's struct (driver_abi.nim) as the lane carries it: timed
  ## when the dispatcher took it, as a driver says nothing of when.
  result = InputEvent(deviceId: event.deviceId, pointerId: event.pointerId, pointerType: event.pointerType.int8,
    button: event.code, code: event.code, x: event.x, y: event.y, action: -1, atMs: -1)
  case DriverInputKind(event.kind)
  of dikPointerAbs:
    result.id = eiPointerMove
    result.flags.incl ifPosition
  of dikPointerRel:
    result.id = eiPointerMove
    result.flags.incl ifRelative
  of dikPointerDown, dikPointerUp:
    result.id = if DriverInputKind(event.kind) == dikPointerDown: eiPointerDown else: eiPointerUp
    if (event.flags.int and ord(difHasPosition)) != 0:
      result.flags.incl ifPosition
  of dikPointerCancel:
    result.id = eiPointerCancel
  of dikWheel:
    result.id = eiWheel
  of dikKeyDown, dikKeyUp:
    result.id = if DriverInputKind(event.kind) == dikKeyDown: eiKeyDown else: eiKeyUp
    if event.value == 2:
      result.flags.incl ifRepeat
  of dikNone:
    result.id = eiCustom

type
  FosInput* {.bycopy.} = object
    ## The ESP32 firmware's `fos_input_t` (frameos_nim.h), field for field:
    ## what its touch panel, keys and Bluetooth keyboard and mouse hand over
    ## (fos_events.c `fos_events_dispatch_input`).
    event*: uint8       ## its EventId
    flags*: uint8       ## FOS_INPUT_* bits: InputFlag's, in order
    pointerType*: int8
    action*: int8
    trailLen*: uint16
    pointerId*, button*, buttons*: int32
    x*, y*, code*: int32
    atMs*: int64
    label*: array[32, char]
    role*: array[16, char]
    trail*: array[64, uint16]

const FosInputSize* = 216 ## FOS_INPUT_SIZE: both sides are pinned to it

static:
  doAssert sizeof(FosInput) == FosInputSize, "FosInput no longer matches fos_input_t (frameos_nim.h)"

proc fixedText(chars: openArray[char]): string =
  for c in chars:
    if c == '\0':
      break
    result.add c

proc inputFromFirmware*(input: FosInput): InputEvent =
  ## The firmware's struct as the lane carries it. An id past the contract's
  ## is no input (`eiCustom`), which the lane refuses.
  result = InputEvent(id: (if input.event.int < ord(eiCustom): EventId(input.event) else: eiCustom),
    pointerType: input.pointerType, action: input.action, deviceId: -1, pointerId: input.pointerId,
    button: input.button, buttons: input.buttons, x: input.x, y: input.y, code: input.code, atMs: input.atMs,
    label: fixedText(input.label), role: fixedText(input.role))
  for flag in InputFlag:
    if (input.flags.int and (1 shl ord(flag))) != 0:
      result.flags.incl flag
  let positions = min(input.trailLen.int, input.trail.len div 2)
  for i in 0 ..< 2 * positions:
    result.trail.add input.trail[i].int32
