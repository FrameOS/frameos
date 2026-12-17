## What the dispatcher knows about a person's input between events, on every
## host: where each pointer is and what it holds, the cursor a relative mouse
## moves, which modifier keys are down, what a key means under the frame's
## keyboard layout, and which GPIO buttons are held. Out of that it makes the
## events a scene hears (docs/events.md "Input").
##
## **The rules are C** (input/fos_input_state.c, one file every host compiles;
## docs/greenfield.md step 5): the pointers, the gestures, the button layer,
## the modifiers. A new rule is a case there and a test in
## tests/test_input_state.nim. This module is its Nim side: the JSON an event
## comes as and goes to a scene as, the panel's geometry, the keyboard tables
## and the questions asked of the host (`bound`, `keyboardAt`).
##
## Pure: no clock (every entry point takes `now`), no channel, no scene. Fed by
## `event_loop.nim`, its numbers from docs/events-contract.json (`gestures`,
## `buttons`, `keyboard`).
##
## Positions are scene pixels — the picture as the viewer sees it, rotation and
## flip applied — from the moment they enter the C; the 0..PointerWireMax wire
## form (docs/events.md) is converted here. That makes the cursor of a
## relative mouse move along the picture's axes on a rotated frame.
##
## Two doors, one set of rules. What a device of the frame made comes as
## values (`applyInput`, an `InputEvent`: a Linux driver's struct, the ESP32's
## touch panel, keys, Bluetooth keyboard and mouse and accelerometer, handed
## over by the firmware as `fos_input_t`); what an HTTP request, a schedule, a
## scene or the preview says comes as JSON (`applyNamedInput`). Both are one
## struct by the time the C reads them.

import std/[json, monotimes, os, strutils, tables]
import ./driver_abi
import ./events
import ./input_event
import ./types
import ./panel_shape
import ./utils/image
import ./keyboard_tables

const inputDir = currentSourcePath().parentDir / "input"
{.passC: "-I" & inputDir.}
{.compile: "input/fos_input_state.c".} # the firmware's CMake has it of its own (components/frameos_nim)
# `nim c -r` looks for changes in Nim files alone: after one in the C, compile
# without `-r` (testament does) or it runs the binary it had.

const
  ## A relative pointer's cursor is drawn (by the Linux runner) for this long
  ## after it last moved, then hidden until it moves again (fos_input_state.c).
  CursorHideMs* = 5000
  ## The most positions a coalesced `pointerMove` carries in `points`: the
  ## moves it stands for that no scene heard (docs/events.md "Pointer"). Past
  ## it every other one goes, the newest stays, so a long wait keeps the
  ## shape of the drag in a bounded payload.
  MovePointsMax* = 64

type
  InputDelivery* = object
    ## One event for the scene, with the origin of what caused it.
    id*: EventId ## `name`'s place in the contract: what the dispatcher's rules go by
    name*: string
    payload*: JsonNode
    origin*: EventOrigin

  CState {.importc: "fos_input_state_t", header: "fos_input_state.h".} = object
    width, height: cint
    lost, cursor_shown, cursor_dirty: bool
    cursor_x, cursor_y: cint
    key_count: uint8

  CEvent {.importc: "fos_input_event_t", header: "fos_input_state.h".} = object
    has, on: uint32
    event, origin: uint8
    relative: bool
    pin, level, x, y, pointer_id, button, linux_code, points_len, move_x, move_y: cint
    at_ms: int64
    delta_x, delta_y, scale: cdouble
    label, role, action, pointer_type, code, key: cstring
    points: ptr UncheckedArray[int32]

  CField {.importc: "fos_input_field_t", header: "fos_input_state.h".} = object
    name: cstring
    kind, offset: uint8

  CPointer {.importc: "fos_input_pointer_t", header: "fos_input_state.h".} = object
    x, y, id: cint
    `type`: array[12, char]

  FieldKind = enum ## fos_input_kind_t
    fkInt, fkLong, fkReal, fkBool, fkText, fkPoints, fkMove

  InputState* = object
    c: CState
    buttonRoles: seq[(int, string)] ## pin -> the role the frame configured
    panelWidth, panelHeight, rotate: int
    flip: string
    bound*: proc (pin: int, label, role, action: string): bool
      ## What event_loop.nim asks of the event maps for this key. `doublePress`
      ## and `triplePress`: whether a rule of the frame's map or the showing
      ## scene's binds it; only then does a short press wait out
      ## `ButtonDoublePressMs` for a second (and its second down for a third),
      ## so a key no rule binds twice is a `press` the moment it comes up. A
      ## `back` press of the key two held keys make (`pin` -1, a label with a
      ## `+`): whether a rule binds Back by its role, not by a key's label —
      ## only then are two keys held together that key; its
      ## `longPress` with no role: whether a rule names a pair by its label
      ## ("DOWN+UP"), which then is a pair too. `longPress`: whether the frame takes the hold for a
      ## gesture of its own (the frame's map binds it to `voiceChat`: the
      ## ESP32 starts listening at the hold and the `up` comes `claimed`);
      ## such a key's long press is left to its `up`. nil: neither.
    keyboardAt*: proc (x, y: int): bool
      ## Whether the keyboard on the screen (a JSX field's, ui/keyboard.nim) is
      ## under (x, y), from the host (event_loop.nim's EventHost); nil: none.
      ## A press there is a key: never an edge swipe, and a tap however the
      ## finger rolled, as long as it lifts on the keyboard.
    cursorScale*: proc (): float
      ## How many scene pixels one count of a relative mouse moves: the
      ## showing scene's render scale, from event_loop.nim. A UI laid out at
      ## half the panel and stretched (scale 2) is crossed as fast as an
      ## unscaled one, so the cursor moves twice as far. nil: 1.
    keyboardLayout: string
    customLayout: CustomKeyboardLayout ## a frame's own (keyboard_tables.nim); none by default

  Call = object
    ## What a call into the C hands its callbacks: the state asked and where
    ## the events it makes go.
    state: ptr InputState
    output: ptr seq[InputDelivery]
    keyText: string

{.push header: "fos_input_state.h".}
var
  fos_input_fields {.importc, nodecl.}: array[34, CField] ## the last two only read
  fos_input_event_names {.importc, nodecl.}: array[EventId, cstring] ## nil for the ones no input makes
  fos_input_nothing {.importc, nodecl.}: CEvent
  hasX {.importc: "FOS_INPUT_X", nodecl.}: uint32
  hasY {.importc: "FOS_INPUT_Y", nodecl.}: uint32
  hasLevel {.importc: "FOS_INPUT_LEVEL", nodecl.}: uint32
  onWake {.importc: "FOS_INPUT_WAKE", nodecl.}: uint32
  onClaimed {.importc: "FOS_INPUT_CLAIMED", nodecl.}: uint32
  onRepeat {.importc: "FOS_INPUT_REPEAT", nodecl.}: uint32
proc fos_input_init(s: ptr CState, width, height: cint, round: bool) {.importc.}
proc fos_input_apply(s: ptr CState, ctx: ptr Call, event: ptr CEvent, now: int64) {.importc.}
proc fos_input_tick(s: ptr CState, ctx: ptr Call, now: int64) {.importc.}
proc fos_input_cancel(s: ptr CState, ctx: ptr Call, origin: uint8, device: cint, mouseToo: bool) {.importc.}
proc fos_input_locate(s: ptr CState, event: ptr CEvent): ptr CPointer {.importc.}
proc fos_input_waits_on_time(s: ptr CState): bool {.importc.}
proc fos_input_pointers_down(s: ptr CState): cint {.importc.}
proc fos_input_keys_down(s: ptr CState): cint {.importc.}
proc fos_input_edge_swipe_px(sideways: bool, width, height: cint): cint {.importc.}
{.pop.}

proc initInputState*(config: FrameConfig): InputState =
  result.keyboardLayout = "us"
  result.customLayout.parent = -1
  if config.isNil:
    fos_input_init(addr result.c, 0, 0, false)
    return
  for button in config.gpioButtons:
    if not button.isNil and button.role.len > 0:
      result.buttonRoles.add((button.pin, button.role))
  result.panelWidth = config.width
  result.panelHeight = config.height
  result.rotate = config.rotate
  result.flip = config.flip
  let turned = config.rotate in [90, 270]
  fos_input_init(addr result.c, cint(if turned: config.height else: config.width),
    cint(if turned: config.width else: config.height), panelIsRound(config.device))
  if not config.inputSettings.isNil and config.inputSettings.keyboardLayout.len > 0:
    result.keyboardLayout = config.inputSettings.keyboardLayout

proc cursorX*(state: InputState): int = state.c.cursor_x.int
  ## Pointer 0, the one cursor every mouse moves, in scene pixels.
proc cursorY*(state: InputState): int = state.c.cursor_y.int
proc pointerInputLost*(state: InputState): bool = state.c.lost
  ## A queue dropped pointer input: what is down gets a cancel.
proc `pointerInputLost=`*(state: var InputState, lost: bool) = state.c.lost = lost
proc pointerInputLostFlag*(state: var InputState): ptr bool = addr state.c.lost
  ## Where the dispatcher's lanes say so (dispatch/fos_dispatch.c).

proc facing*(state: InputState, role: string): string =
  ## What a key that points somewhere means on this frame (docs/events.md
  ## "Buttons", rotation): `left`, `right`, `up` and `down` name where a key
  ## sits on the board as it comes, unrotated, and a scene hears them as
  ## `next` (towards the right or the bottom of the picture it sees) or
  ## `prev`, the way a touch on the same frame turns (`panelToScenePoint`):
  ## a reTerminal turned upside down has its next key on the right. Any
  ## other role is what it is: a knob's clockwise stays clockwise.
  var dx, dy: int
  case role
  of "left": dx = -1
  of "right": dx = 1
  of "up": dy = -1
  of "down": dy = 1
  else: return role
  var sx = dx
  var sy = dy
  if state.panelWidth > 2 and state.panelHeight > 2:
    let cx = state.panelWidth div 2
    let cy = state.panelHeight div 2
    let reach = max(1, min(cx, cy) div 2)
    let a = panelToScenePoint(cx, cy, state.panelWidth, state.panelHeight, state.rotate, state.flip)
    let b = panelToScenePoint(cx + dx * reach, cy + dy * reach, state.panelWidth, state.panelHeight,
      state.rotate, state.flip)
    sx = b.x - a.x
    sy = b.y - a.y
  if (if abs(sx) >= abs(sy): sx > 0 else: sy > 0): "next" else: "prev"

proc buttonRole*(state: InputState, pin: int, label: string): string =
  ## The configured role of a button, or the default its label carries, as
  ## this frame's rotation makes it (`facing`).
  for (configuredPin, role) in state.buttonRoles:
    if configuredPin == pin:
      return state.facing(role)
  state.facing(buttonRoleForLabel(label.strip().toUpperAscii()))

proc roleOf(state: InputState, pin: int, label, given: string): string =
  ## A key event's role: the one it says, or its button's.
  if given.len == 0: state.buttonRole(pin, label) else: state.facing(given)

proc thinPoints*[T](points: var seq[T]) =
  ## `points` (x, y, x, y, ...) down to MovePointsMax pairs: every other pair
  ## goes, from the oldest, and the newest stays.
  while points.len > 2 * MovePointsMax:
    var kept = newSeqOfCap[T](points.len div 2 + 2)
    var i = 0
    while i + 3 < points.len:
      kept.add points[i]
      kept.add points[i + 1]
      i += 4
    kept.add points[^2]
    kept.add points[^1]
    points = move(kept)

proc wireToScene(state: InputState, wireX, wireY: int): (cint, cint) =
  ## The 0..PointerWireMax wire position across the panel as a scene pixel
  ## (the C holds it to the screen).
  if state.panelWidth > 0 and state.panelHeight > 0:
    let point = pointerToScenePoint(wireX, wireY, state.panelWidth, state.panelHeight, state.rotate, state.flip)
    (point.x.cint, point.y.cint)
  else:
    (wireX.cint, wireY.cint)

proc toScene(state: InputState, event: var CEvent, wire: seq[int32], points: var seq[int32]) =
  ## The positions a queue coalesced into a move, as scene pixels in `points`,
  ## which the event then shows.
  let (width, height) = (max(state.c.width.int, 1), max(state.c.height.int, 1))
  for i in 0 ..< min(wire.len, 2 * MovePointsMax) div 2:
    let (x, y) = state.wireToScene(wire[2 * i].int, wire[2 * i + 1].int)
    points.add clamp(x.int, 0, if state.c.width > 0: width - 1 else: PointerWireMax).int32
    points.add clamp(y.int, 0, if state.c.height > 0: height - 1 else: PointerWireMax).int32
  if points.len > 0:
    event.points = cast[ptr UncheckedArray[int32]](addr points[0])
    event.points_len = points.len.cint

# ------------------------------------------------------- what the C asks back

proc inputEventName*(id: EventId): string =
  ## The name of an event the input state makes or a device sends as values.
  $fos_input_event_names[id]

proc fos_input_emit(call: ptr Call, event: ptr CEvent) {.exportc, cdecl.} =
  ## An event the C made, as the scene hears it: its fields in the table's
  ## order.
  let payload = newJObject()
  for i in 0 ..< 32:
    if (event.has shr i and 1) == 0:
      continue
    let at = cast[pointer](cast[uint](event) + fos_input_fields[i].offset.uint)
    payload.fields[$fos_input_fields[i].name] =
      case FieldKind(fos_input_fields[i].kind)
      of fkInt: newJInt(cast[ptr int32](at)[])
      of fkLong: newJInt(cast[ptr int64](at)[])
      of fkReal: newJFloat(cast[ptr cdouble](at)[])
      of fkBool: newJBool((event.on shr i and 1) != 0)
      of fkText: newJString($cast[ptr cstring](at)[])
      of fkPoints:
        let points = newJArray()
        for j in 0 ..< event.points_len:
          points.elems.add newJInt(event.points[j])
        points
      of fkMove: nil
  call.output[].add InputDelivery(id: EventId(event.event), name: inputEventName(EventId(event.event)),
    payload: payload, origin: EventOrigin(event.origin))

proc fos_input_bound(call: ptr Call, pin: cint, label, role, action: cstring): bool {.exportc, cdecl.} =
  not call.state.bound.isNil and call.state.bound(pin.int, $label, $role, $action)

proc fos_input_on_keyboard(call: ptr Call, x, y: cint): bool {.exportc, cdecl.} =
  not call.state.keyboardAt.isNil and call.state.keyboardAt(x.int, y.int)

proc fos_input_inside_round(width, height, x, y, inset: cint): bool {.exportc, cdecl.} =
  insideRound(width.int, height.int, x.int, y.int, inset.int)

proc fos_input_key_text(call: ptr Call, code: cstring, shift, capsLock, altGr: bool): cstring {.exportc, cdecl.} =
  ## What `code` means right now: a named key, or the layout's character under
  ## the modifiers held. "Unidentified" is the W3C's word for a key it has no
  ## name for (a gamepad button, a code the tables do not know).
  let code = $code
  call.keyText = keyNamedValue(code)
  if call.keyText.len == 0:
    let (base, shifted, third) = keyboardLayoutKey(call.state.keyboardLayout, code, call.state.customLayout)
    # Caps lock is a letter's alone.
    let upper = shift != (capsLock and code.len == 4 and code.startsWith("Key"))
    call.keyText =
      if altGr and third.len > 0: third
      elif upper and shifted.len > 0: shifted
      elif base.len > 0: base
      else: "Unidentified"
  call.keyText.cstring

# ------------------------------------------------------------------- entries

proc apply(state: var InputState, event: var CEvent, now: MonoTime, output: var seq[InputDelivery]) =
  var call = Call(state: addr state, output: addr output)
  if event.relative and not state.cursorScale.isNil:
    event.scale = state.cursorScale()
  fos_input_apply(addr state.c, addr call, addr event, now.ticks)

proc applyInput*(state: var InputState, event: InputEvent, origin: EventOrigin,
                 now: MonoTime, output: var seq[InputDelivery]) =
  ## One input event a device of the frame made (input_event.nim) -> the events
  ## it means. The rules are the JSON door's (`applyNamedInput`): a device
  ## that says when it saw an edge (`ifStamped`) has it timed from there.
  if event.id == eiPointerCancel and event.pointerId < 0:
    var call = Call(state: addr state, output: addr output)
    fos_input_cancel(addr state.c, addr call, origin.uint8, event.deviceId, event.pointerType.int == ord(dptMouse))
    return
  var e = fos_input_nothing
  var code, role: string
  var trail: seq[int32]
  e.event = event.id.uint8
  e.origin = origin.uint8
  if ifStamped in event.flags:
    e.at_ms = event.atMs
  case event.id
  of eiWheel:
    # x, y are the notches here: a wheel is at the cursor.
    e.delta_x = event.x.cdouble
    e.delta_y = event.y.cdouble
  of eiKeyDown, eiKeyUp:
    code = linuxKeyCode(event.code.int)
    e.code = code.cstring
    e.linux_code = event.code
    if ifRepeat in event.flags:
      e.on = onRepeat
  of eiGpio, eiButton:
    e.pin = event.code
    e.label = event.label.cstring
    role = state.roleOf(event.code.int, event.label, event.role)
    e.role = role.cstring
    if event.id == eiGpio:
      e.action = if event.action == 0: "down" elif event.action == 1: "up" else: ""
    elif event.action >= 0 and event.action.int < ButtonActions.len:
      e.action = ButtonActions[event.action].cstring
    if ifLevel in event.flags:
      e.has = hasLevel
      e.level = event.action.cint
    if ifWake in event.flags: e.on = onWake
    if ifClaimed in event.flags: e.on = e.on or onClaimed
  else:
    e.pointer_id = event.pointerId
    e.pointer_type = if event.pointerType == ord(dptTouch): "touch" elif event.pointerType == ord(dptPen): "pen" else: "mouse"
    e.button = event.button
    if ifRelative in event.flags:
      e.relative = true
      e.pointer_id = 0
      e.move_x = event.x
      e.move_y = event.y
    elif ifPosition in event.flags:
      e.has = hasX or hasY
      (e.x, e.y) = state.wireToScene(event.x.int, event.y.int)
      state.toScene(e, event.trail, trail)
  state.apply(e, now, output)

proc applyDriverInput*(state: var InputState, event: DriverInputEvent, origin: EventOrigin,
                       now: MonoTime, output: var seq[InputDelivery], trail: seq[int32] = @[]) =
  ## One struct from a Linux input driver (frameos/driver_abi). `trail`: the
  ## wire positions of the absolute moves coalesced into it.
  var input = inputFromDriver(event)
  input.trail = trail
  state.applyInput(input, origin, now, output)

proc readFields(event: var CEvent, payload: JsonNode, trail: var seq[int32]) =
  ## The fields of a JSON event the C knows, each only where it is of its
  ## kind; `payload` outlives the call the texts are read in.
  for i in 0 ..< fos_input_fields.len:
    let value = payload{$fos_input_fields[i].name}
    if value.isNil:
      continue
    let at = cast[pointer](cast[uint](addr event) + fos_input_fields[i].offset.uint)
    var kind = FieldKind(fos_input_fields[i].kind)
    case kind
    of fkInt, fkLong, fkMove:
      if value.kind != JInt: continue
      if kind == fkLong: cast[ptr int64](at)[] = value.num
      else: cast[ptr int32](at)[] = clamp(value.num, int32.low.int64, int32.high.int64).int32
      if kind == fkMove:
        event.relative = true
        continue
    of fkReal: cast[ptr cdouble](at)[] = value.getFloat()
    of fkBool:
      if value.getBool(): event.on = event.on or (1'u32 shl i)
    of fkText:
      if value.kind != JString: continue
      cast[ptr cstring](at)[] = value.str.cstring
    of fkPoints:
      if value.kind != JArray: continue
      for j in 0 ..< min(value.elems.len, 2 * MovePointsMax) div 2:
        if value.elems[2 * j].kind == JInt and value.elems[2 * j + 1].kind == JInt:
          trail.add value.elems[2 * j].num.int32
          trail.add value.elems[2 * j + 1].num.int32
    event.has = event.has or (1'u32 shl i)

proc applyNamedInput*(state: var InputState, name: string, payload: JsonNode, origin: EventOrigin,
                      now: MonoTime, output: var seq[InputDelivery]): bool =
  ## An input event as JSON — from the preview, an HTTP request, a schedule, a
  ## scene, or an older driver — under its new name or an old one. Positions
  ## on the wire are 0..PointerWireMax across the panel (docs/events.md); a
  ## payload without one is at the pointer's last position. False when `name`
  ## is not an input event this module makes: the caller delivers it as it is.
  let id = eventIdOf(name)
  if eventPolicy(id).device == edMotion:
    # The frame's accelerometer (docs/accelerometer.md): the firmware made
    # the gesture already, so it is delivered as it came, through the maps
    # and to a scene only when it listens, as any input is.
    output.add(InputDelivery(id: id, name: name, payload: payload, origin: origin))
    return true
  if eventPolicy(id).class != ecInput or id == eiUiTimer:
    return false
  var e = fos_input_nothing
  var trail, points: seq[int32]
  var code, role: string
  e.readFields(payload, trail)
  e.event = id.uint8
  e.origin = origin.uint8
  let position = hasX or hasY
  if (e.has and position) == position:
    (e.x, e.y) = state.wireToScene(e.x.int, e.y.int)
  case id
  of eiTap, eiDoubleTap, eiLongPress, eiSwipe, eiEdgeSwipe, eiPinch:
    # Injected, not made here: the position is converted, the rest passes.
    let at = fos_input_locate(addr state.c, addr e)
    let delivered = copy(payload)
    delivered.fields["x"] = newJInt(at.x)
    delivered.fields["y"] = newJInt(at.y)
    delivered.fields["pointerId"] = newJInt(at.id)
    delivered.fields["pointerType"] = newJString($cast[cstring](addr at.`type`[0]))
    output.add(InputDelivery(id: id, name: name, origin: origin, payload: delivered))
    return true
  of eiKeyDown, eiKeyUp:
    # The 2026.9.21 payload: `key` was the Linux name, `code` its number.
    let number = payload{"code"}
    if not number.isNil and number.kind == JInt:
      e.linux_code = number.num.cint
    if e.code[0] == '\0':
      code = linuxKeyCode(e.linux_code.int)
      e.code = code.cstring
  of eiGpio, eiButton:
    role = state.roleOf(e.pin.int, $e.label, $e.role)
    e.role = role.cstring
  of eiPointerMove, eiMouseMove:
    state.toScene(e, trail, points)
  else:
    discard
  state.apply(e, now, output)
  true

proc tick*(state: var InputState, now: MonoTime, output: var seq[InputDelivery]) =
  ## Time passing: a pointer or a button held long enough is a `longPress`,
  ## a short button press whose double-press window closed is a `press`, a
  ## cursor nobody moved hides. A host calls this between events, never on
  ## one's way in: an edge that was seen earlier (`atMs`) advances the state
  ## to its own time. A host that cannot tick (the ESP32 in a render) gets a
  ## long press at its next tick or edge (a pointer's on release), and a
  ## button's `press` the same.
  var call = Call(state: addr state, output: addr output)
  fos_input_tick(addr state.c, addr call, now.ticks)

proc cancelPointers*(state: var InputState, origin: EventOrigin, output: var seq[InputDelivery],
                     deviceId = -1, mouseToo = true) =
  ## Every pointer that is down lets go: the queue dropped input between a down
  ## and its up, or a device went away (`deviceId`: only that device's
  ## pointers, and the cursor when `mouseToo`). A scene holding a drag hears it.
  var call = Call(state: addr state, output: addr output)
  fos_input_cancel(addr state.c, addr call, origin.uint8, deviceId.cint, mouseToo)

proc edgeSwipePx*(edge: string, width, height: int): int =
  ## How far from its edge a held press must go to be the frame's swipe:
  ## `GestureEdgeSwipePercent` of the screen across that edge, never less
  ## than `GestureSwipeMinPx` (docs/events.md "Edge swipes"; the ESP32's chirp
  ## mirrors it, fos_touch_edge_step).
  fos_input_edge_swipe_px(edge == "left" or edge == "right", width.cint, height.cint).int

proc setCustomKeyboardLayout*(state: var InputState, json: string) =
  ## A frame's own layout as JSON (keyboard_tables.nim), read before the
  ## layout's own keys; "" for none. Raises a ValueError naming what is
  ## wrong, and keeps the one it had then.
  state.customLayout = customKeyboardLayout(json)

proc cursorVisible*(state: InputState): bool =
  ## Whether the host should draw the cursor: a relative mouse moved it lately.
  state.c.cursor_shown

proc takeCursorDirty*(state: var InputState): bool =
  result = state.c.cursor_dirty
  state.c.cursor_dirty = false

proc cursorSpace*(state: InputState): (int, int) =
  ## The scene's size in pixels: what `cursorX` / `cursorY` are positions in.
  (state.c.width.int, state.c.height.int)

proc waitsOnTime*(state: InputState): bool =
  ## Whether a `tick` soon has something to make: a hold on its way to its
  ## `longPress`, a short press in its double-press window, whoever pressed it.
  fos_input_waits_on_time(unsafeAddr state.c)

proc pointersDown*(state: InputState): int =
  ## How many pointers are held: what a host asks to know whether to tick.
  fos_input_pointers_down(unsafeAddr state.c).int

proc buttonsHeld*(state: InputState): int =
  fos_input_keys_down(unsafeAddr state.c).int

proc buttonsBusy*(state: InputState): int =
  ## Keys down plus short presses (and held-back pairs) still in their
  ## window: a `press`, `doublePress`, `triplePress` or `longPress` is still
  ## to come. A host keeps ticking while a tap waits, so its `press` arrives
  ## on time.
  state.c.key_count.int
