## What the dispatcher knows about a person's input between events, on every
## host: where each pointer is and what it holds, the cursor a relative mouse
## moves, which modifier keys are down, what a key means under the frame's
## keyboard layout, and which GPIO buttons are held. Out of that it makes the
## events a scene hears — one `pointerMove` per motion report with the position
## every pointer event carries, `textInput` from a key, `tap` / `doubleTap` /
## `longPress` / `swipe` from a down and an up, `pinch` from two fingers, a button's `gpio` edges and
## the `button` press / doublePress / triplePress / longPress they add up to — so the three hosts
## agree on all of it, and a driver or a preview has to say only what it saw.
##
## Pure: no clock (every entry point takes `now`), no channel, no scene. Fed by
## `event_loop.nim`, tested by `tests/test_input_state.nim`, its numbers from
## docs/events-contract.json (`gestures`, `buttons`, `keyboard`).
##
## Positions are scene pixels — the picture as the viewer sees it, rotation and
## flip applied — from the moment they enter here; the 0..PointerWireMax wire
## form (docs/events.md) is converted at the door. That makes the cursor of a
## relative mouse move along the picture's axes on a rotated frame.
##
## Two doors, one set of rules. What a device of the frame made comes as
## values (`applyInput`, an `InputEvent`: a Linux driver's struct, the ESP32's
## touch panel, keys, Bluetooth keyboard and mouse and accelerometer, handed
## over by the firmware as `fos_input_t`); what an HTTP request, a schedule, a
## scene or the preview says comes as JSON (`applyNamedInput`), read where it
## lands. Both end in the same procs below.

import std/[json, math, monotimes, strutils, tables, times]
import ./driver_abi
import ./events
import ./input_event
import ./types
import ./panel_shape
import ./utils/image
import std/unicode
import ./keyboard_tables

const
  ## A relative pointer's cursor is drawn (by the Linux runner) for this long
  ## after it last moved, then hidden until it moves again.
  CursorHideMs* = 5000
  ## The most positions a coalesced `pointerMove` carries in `points`: the
  ## moves it stands for that no scene heard (docs/events.md "Pointer"). Past
  ## it every other one goes, the newest stays, so a long wait keeps the
  ## shape of the drag in a bounded payload.
  MovePointsMax* = 64

type
  InputDelivery* = object
    ## One event for the scene, with the origin of what caused it.
    name*: string
    payload*: JsonNode
    origin*: EventOrigin

  ButtonKey = object
    ## A key the button layer has not finished with: held (`down`), or a
    ## short press of a key some rule binds a `doublePress` or `triplePress`
    ## of, over and not yet a `press` (a down of the same pin within
    ## `ButtonDoublePressMs` of `releasedAt` makes the pair a `doublePress`
    ## instead; once the window has passed it is a `press`), or a pair held
    ## back for a third press (`third`: a down within the window makes it a
    ## `triplePress`; once the window has passed it is the `doublePress`). A
    ## key no rule binds twice is a `press` at its `up`, and never waits. One
    ## record for all of it, so the ESP32 carries one set of seq hooks.
    pin: int
    label, role: string
    origin: EventOrigin
    down: bool
    downAt, releasedAt: MonoTime
    atMs: int       ## the down edge's `atMs`, -1 without one: the `press` or `longPress` it becomes says it
    durationMs: int ## a waiting tap's hold
    twice: bool     ## the second (or third) down of a run: no long press, no `press`
    longPressed: bool ## its `longPress` came while it was held: its `up` makes nothing more
    third: bool     ## the second down, held back: a third may make the run a `triplePress`
    wake: bool      ## began with the down that woke the device: its button-layer event says so
    chord: bool     ## held together with another key: half of the frame's two-key Back key, nothing of its own

type PointerRecord = object
  id: int
  x, y: int
  buttons: int
  pointerType: string
  origin: EventOrigin
  down: bool
  downAt: MonoTime
  seen: MonoTime    ## when its last press, move or release was seen (their `atMs`)
  downX, downY: int
  moved: bool       ## left the tap slop while down
  longPressed: bool
  hasLastTap: bool
  lastTapAt: MonoTime
  lastTapX, lastTapY: int
  # A touch or a pen press that began within `GestureEdgePx` of an edge
  # (`edge`, "" for none) is held back (`edgeHeld`, its pointerDown) until it
  # is an `edgeSwipe` — then the frame's (`edgeTaken`), and the scene hears
  # nothing of it — or not: then the held press goes out, late, and the rest
  # as it comes. `downStamped`: its down carried the glass's own time
  # (`atMs`), so a move is timed against it only when it carries one too.
  edge: string
  downStamped: bool
  edgeHeld: seq[InputDelivery]
  edgeTaken: bool
  onKeys: bool ## went down on the keyboard on the screen (`keyboardAt`)
  # Two fingers down together are a pair (`pairedWith`, the other's id; -1
  # for none), each from where it was when the second went down
  # (`pairX`, `pairY`). When the first lifts, a pair that moved is a `pinch`,
  # and neither finger makes a gesture of its own (`pinched`).
  pairedWith: int
  pairX, pairY: int
  pinched: bool

type
  InputState* = object
    buttonRoles: seq[(int, string)] ## pin -> the role the frame configured
    buttons: seq[ButtonKey]         ## held, or a short press in its double-press window
    chordLabel: string              ## the two keys held together now, "LEFT+RIGHT"; "" for none
    chordAt: MonoTime               ## when the second of them went down: its hold is timed from there
    chordAtMs: int
    chordOrigin: EventOrigin
    chordDone: bool                 ## its `press` or `longPress` came: the ups make nothing more
    chordRole: string               ## "back" where the pair is the frame's Back key, else "" (`chordWanted`)
    width, height: int             ## scene pixels
    panelWidth, panelHeight, rotate: int
    flip: string
    cursorX*, cursorY*: int        ## pointer 0: the one cursor every mouse moves
    pointers: seq[PointerRecord]   ## a handful at most: a search beats a table's code
    pointerInputLost*: bool        ## a queue dropped pointer input: what is down gets a cancel
    bound*: proc (pin: int, label, role, action: string): bool
      ## What event_loop.nim asks of the event maps for this key. `doublePress`
      ## and `triplePress`: whether a rule of the frame's map or the showing
      ## scene's binds it; only then does a short press wait out
      ## `ButtonDoublePressMs` for a second (and its second down for a third),
      ## so a key no rule binds twice is a `press` the moment it comes up. A
      ## `back` press of the key two held keys make (`pin` -1, a label with a
      ## `+`): whether a rule binds Back by its role, not by a key's label —
      ## only then are two keys held together that key (`chordWanted`); its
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
    round: bool                      ## only the inscribed circle shows and takes touches (panel_shape.nim)
    cursorScale*: proc (): float
      ## How many scene pixels one count of a relative mouse moves: the
      ## showing scene's render scale, from event_loop.nim. A UI laid out at
      ## half the panel and stretched (scale 2) is crossed as fast as an
      ## unscaled one, so the cursor moves twice as far. nil: 1.
    cursorCarryX, cursorCarryY: float ## what a fractional scale left of a move, so slow moves still add up
    # A relative mouse (its drawn cursor, the wheel) and a keyboard: Linux and
    # the preview have them, and an ESP32 has them over Bluetooth
    # (embedded/esp32/main/fos_bt.c).
    cursorMovedAt: MonoTime
    cursorEverMoved: bool
    cursorShown: bool
    cursorDirty*: bool             ## the host should draw (or clear) the cursor
    keyboardLayout: string
    customLayout: CustomKeyboardLayout ## a frame's own (keyboard_tables.nim); none by default
    shift, ctrl, altLeft, altRight, meta, capsLock: bool

proc initInputState*(config: FrameConfig): InputState =
  result = InputState(buttonRoles: @[], buttons: @[])
  result.keyboardLayout = "us"
  result.customLayout.parent = -1
  if config.isNil:
    return
  for button in config.gpioButtons:
    if not button.isNil and button.role.len > 0:
      result.buttonRoles.add((button.pin, button.role))
  result.round = panelIsRound(config.device)
  result.panelWidth = config.width
  result.panelHeight = config.height
  result.rotate = config.rotate
  result.flip = config.flip
  if config.rotate in [90, 270]:
    result.width = config.height
    result.height = config.width
  else:
    result.width = config.width
    result.height = config.height
  if not config.inputSettings.isNil and config.inputSettings.keyboardLayout.len > 0:
    result.keyboardLayout = config.inputSettings.keyboardLayout
  # A cursor parked in a corner needs a full sweep of the desk before it is
  # anywhere useful: start at the centre.
  result.cursorX = max(0, result.width div 2)
  result.cursorY = max(0, result.height div 2)

proc msSince(now, then: MonoTime): int =
  int(inMilliseconds(now - then))

proc isInt(payload: JsonNode, key: string): bool =
  ## `payload{key}` is nil without the key, and `.kind` on nil is a nil
  ## dereference (the ESP32 bench found that once; wasm hides it).
  let node = payload{key}
  not node.isNil and node.kind == JInt

proc seenAt(atMs: int64, now: MonoTime): MonoTime =
  ## When the driver saw this edge: its `atMs` (ms on the host's monotonic
  ## clock, the one `now` reads; CLOCK_MONOTONIC on Linux, esp_timer on the
  ## ESP32), or `now` for a producer that gives none. An ESP32 drains its
  ## button queue between renders, so an edge can be half a minute old by the
  ## time it is delivered; measuring the hold from `now` made a tap during a
  ## panel refresh a 30 s long press. A time in the future is a clock the
  ## producer does not share: it reads as now. -1: none.
  if atMs >= 0:
    let nowMs = now.ticks div 1_000_000
    let ago = nowMs - atMs
    if ago > 0:
      return now - initDuration(milliseconds = ago)
  now

proc stampOf(payload: JsonNode): int64 =
  ## A JSON event's `atMs`, -1 without one.
  let atMs = payload{"atMs"}
  if not atMs.isNil and atMs.kind == JInt: atMs.getInt().int64 else: -1

proc seenAt(payload: JsonNode, now: MonoTime): MonoTime =
  seenAt(payload.stampOf, now)

# ------------------------------------------------------------------- buttons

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

const ChordProbe = "+" ## the label `chordWanted` asks the maps about: no key has it

proc chordWanted(state: InputState): string =
  ## Whether two keys held together are one key, and what it is: "back" where
  ## they are the frame's Back key (docs/events.md "Buttons"), a map binding a
  ## `back` press by role, as the default map of a board with no key of its
  ## own for Back does, and not by a key's label (EXIT's, an Inky's D); ""
  ## where a map names a pair by its label alone (the Sticky's screen lock,
  ## docs/buttons.md), which is that pair's and nothing else's; "-" for
  ## neither: nothing would hear it, and a scene that wants two keys at once
  ## (a game) keeps them.
  if state.bound.isNil:
    return "-"
  if state.bound(-1, ChordProbe, "back", "press"):
    return "back"
  if state.bound(-1, ChordProbe, "", "longPress"):
    return ""
  "-"

proc addButton(output: var seq[InputDelivery], name: string, origin: EventOrigin, pin: int,
               label, role, action: string, atMs = -1, durationMs = -1, level = -1, wake = false,
               claimed = false) =
  ## One `gpio` (an edge) or `button` (a press) event for the scene. Every one
  ## is built here, so the ESP32 carries this code once: the four fields each
  ## has, then the optional ones when set.
  let payload = %*{"pin": pin, "label": label, "role": role, "action": action}
  if level >= 0:
    payload["level"] = %level
  if wake:
    payload["wake"] = %true
  if claimed:
    payload["claimed"] = %true
  if atMs >= 0:
    payload["atMs"] = %atMs
  if durationMs >= 0:
    payload["durationMs"] = %durationMs
  output.add(InputDelivery(name: name, origin: origin, payload: payload))

proc keyFor(state: InputState, pin: int, label: string): int =
  ## A key is its pin and its label. On a frame a pin's label never changes;
  ## the preview's buttons have no pin at all (-1), and a tap on A then on B
  ## is two presses, not a double press.
  for index, key in state.buttons:
    if key.pin == pin and key.label == label:
      return index
  -1

proc tickButtons(state: var InputState, now: MonoTime, output: var seq[InputDelivery]) =
  ## Time passing for the button layer: a key held `ButtonLongPressMs` is a
  ## `longPress` then, while it is still down, so whoever holds it knows when
  ## to let go (its `up` makes nothing more); a short press whose double-press
  ## window has closed is a `press`, a pair held back for a third press whose
  ## window has closed the `doublePress`.
  # Two keys held together (the frame's Back key, `chordWanted`): their hold is
  # one long press, the Back key's, while both are still down.
  if state.chordLabel.len > 0 and not state.chordDone and msSince(now, state.chordAt) >= ButtonLongPressMs:
    state.chordDone = true
    output.addButton(evButton, state.chordOrigin, -1, state.chordLabel, state.chordRole, "longPress", state.chordAtMs,
      msSince(now, state.chordAt))
  var index = 0
  while index < state.buttons.len:
    let key = state.buttons[index]
    if key.down:
      # Not the second down of a run (a double press is that and nothing
      # more; a held-back pair is decided by its `up`), not half of two keys
      # held together, not a key the frame takes at the hold.
      if not key.twice and not key.longPressed and not key.chord and msSince(now, key.downAt) >= ButtonLongPressMs and
          (state.bound.isNil or not state.bound(key.pin, key.label, key.role, "longPress")):
        state.buttons[index].longPressed = true
        output.addButton(evButton, key.origin, key.pin, key.label, key.role, "longPress", key.atMs,
          msSince(now, key.downAt), wake = key.wake)
      inc index
    elif msSince(now, key.releasedAt) > ButtonDoublePressMs:
      if key.third:
        output.addButton(evButton, key.origin, key.pin, key.label, key.role, "doublePress", key.atMs,
          wake = key.wake)
      else:
        output.addButton(evButton, key.origin, key.pin, key.label, key.role, "press", key.atMs, key.durationMs,
          wake = key.wake)
      state.buttons.delete(index)
    else:
      inc index

proc button(state: var InputState, name: string, pin: int, label, givenRole, action: string, atMs: int,
            given: int, wake, claimed, hasLevel: bool, level: int, origin: EventOrigin, now: MonoTime,
            output: var seq[InputDelivery]) =
  ## GPIO buttons, as two events (docs/events.md, "Buttons").
  ##
  ## An edge — `gpio` with `level` (0 is down: the line is pulled up) or the
  ## action `down` / `up` — is delivered at once as `gpio`, and fed to the
  ## button layer, which makes a `button` `press` / `doublePress` /
  ## `triplePress` / `longPress` out of the edges, each press exactly one of
  ## them. Producers
  ## until 2026.10.16 sent their edges as `button` (with `level`, the action
  ## `down` / `up`, or before that `press` / `release`); such a `button` is an
  ## edge too, so they still work.
  ##
  ## A `button` that is not an edge — HTTP, the cloud, a schedule or a scene
  ## saying a button was pressed — moved no line and has nothing to time: it
  ## is delivered as said, with no `action` meaning `press`. A `gpio` that
  ## names no edge moved no line either, and is dropped.
  ##
  ## Time is the edge's: a driver that says when it saw the edge (`atMs`) has
  ## every rule timed from there, and the button layer advances to that
  ## moment before the edge applies (a `press` whose window closed before
  ## this down comes first). A host must therefore not tick to now on an
  ## event's way in: a tick is time passing between events.
  ##
  ## An `up` with `claimed` is a key the frame took for a gesture of its own
  ## (the ESP32's voice key held, docs/voice-chat.md): the edge is
  ## delivered as the line it is, and the button layer makes nothing of the
  ## press — no `press`, no `longPress`, and no double-press window opens.
  ##
  ## The edge's facts as values: a device's struct (`applyInput`) or a JSON
  ## event read (`buttonFromPayload`). `givenRole` "" is the label's default.
  let role = if givenRole.len == 0: state.buttonRole(pin, label) else: state.facing(givenRole)
  if not (hasLevel or action in ["down", "up"]):
    if name == evButton:
      output.addButton(evButton, origin, pin, label, role, if action.len == 0: "press" else: action, atMs, given,
        wake = wake)
    return
  let down = if hasLevel: level == 0 else: action == "down"
  let at = seenAt(atMs.int64, now)
  state.tickButtons(at, output) # a tap whose window closed before this edge is a press first
  let index = state.keyFor(pin, label)
  if down:
    output.addButton(evGpio, origin, pin, label, role, "down", atMs, level = 0, wake = wake)
    # A key still waiting out its window makes this down the double press,
    # or the triple press when its pair was held back for one; one still
    # held missed its `up`, and this down starts over. The down that woke
    # the device is a press like any other: the ESP32 stamps it (at the
    # reset when the key is still down once it can look, else when it first
    # saw it), and its hold, its `up` and a second tap follow.
    let twice = index >= 0 and not state.buttons[index].down
    let thrice = twice and state.buttons[index].third
    let startedByWake = wake or (twice and state.buttons[index].wake)
    if index >= 0:
      state.buttons.delete(index)
    # Another key already held: on a frame with no key for Back, the two are
    # that key (docs/events.md "Buttons", two keys together), and neither
    # makes a press or a long press of its own; a third joins them, unheard.
    var chord = state.chordLabel.len > 0
    if not chord and not twice:
      for other in state.buttons.mitems:
        # Held a long press already (a voice key the frame took at the hold):
        # no pair.
        if other.down and not other.longPressed and not other.chord and
            msSince(at, other.downAt) < ButtonLongPressMs:
          let role = state.chordWanted()
          if role != "-":
            state.chordRole = role
            other.chord = true
            chord = true
            state.chordLabel = if other.label < label: other.label & "+" & label else: label & "+" & other.label
            state.chordAt = at
            state.chordAtMs = atMs
            state.chordOrigin = origin
            state.chordDone = false
          break
    # The second down waits for a third only where a rule binds one.
    let third = twice and not thrice and not chord and not state.bound.isNil and
      state.bound(pin, label, role, "triplePress")
    state.buttons.add(ButtonKey(pin: pin, label: label, role: role, origin: origin, down: true,
      downAt: at, atMs: atMs, twice: twice and not chord, third: third, wake: startedByWake, chord: chord))
    if chord:
      discard
    elif thrice:
      output.addButton(evButton, origin, pin, label, role, "triplePress", atMs, wake = startedByWake)
    elif twice and not third:
      output.addButton(evButton, origin, pin, label, role, "doublePress", atMs, wake = startedByWake)
  elif index < 0 or not state.buttons[index].down:
    # No down to measure from (a key held since before the driver started):
    # the host's own count if it gave one.
    output.addButton(evGpio, origin, pin, label, role, "up", atMs, max(given, 0), level = 1, claimed = claimed)
  else:
    let key = state.buttons[index]
    let duration = msSince(at, key.downAt)
    output.addButton(evGpio, origin, pin, label, role, "up", atMs, duration, level = 1, claimed = claimed)
    if key.chord:
      # Half of two keys held together: the first to come up is their press,
      # unless their hold already was their long press.
      state.buttons.delete(index)
      if not state.chordDone:
        state.chordDone = true
        output.addButton(evButton, state.chordOrigin, -1, state.chordLabel, state.chordRole, "press", state.chordAtMs,
          msSince(at, state.chordAt))
      var held = false
      for other in state.buttons:
        held = held or other.chord
      if not held:
        state.chordLabel = ""
    elif claimed or key.longPressed:
      # The frame's own gesture took this press, or its long press came
      # while it was held: the key is done, and nothing more follows.
      state.buttons.delete(index)
    elif not key.twice and duration < ButtonLongPressMs and
        (state.bound.isNil or not (state.bound(pin, label, role, "doublePress") or
          state.bound(pin, label, role, "triplePress"))):
      # A short press of a key no rule binds twice: a `press` now. Two of them
      # quickly are two presses (docs/events.md "Buttons"): the same digit on
      # a calculator twice, the next key two steps.
      state.buttons.delete(index)
      output.addButton(evButton, key.origin, pin, label, role, "press", key.atMs, duration, wake = key.wake)
    elif (not key.twice or key.third) and duration < ButtonLongPressMs:
      # A short press: it waits out its window before it is a `press`; a
      # held-back pair, before it is the `doublePress`.
      state.buttons[index].down = false
      state.buttons[index].releasedAt = at
      state.buttons[index].durationMs = duration
    else:
      state.buttons.delete(index)
      if key.third:
        # A held-back pair whose second press was held: no third comes now.
        output.addButton(evButton, key.origin, pin, label, role, "doublePress", key.atMs, wake = key.wake)
      elif not key.twice:
        # Held at least `ButtonLongPressMs` with no tick between (a host busy
        # the whole hold, or a key the frame takes at the hold that it did
        # not): the long press now, with how long it was. (A double press is
        # that and nothing more.)
        output.addButton(evButton, key.origin, pin, label, role, "longPress", key.atMs, duration, wake = key.wake)

proc buttonFromPayload(state: var InputState, name: string, payload: JsonNode, origin: EventOrigin,
                       now: MonoTime, output: var seq[InputDelivery]) =
  ## A `gpio` or `button` as JSON (HTTP, a schedule, a scene, the preview).
  state.button(name, payload{"pin"}.getInt(-1), payload{"label"}.getStr(), payload{"role"}.getStr(),
    payload{"action"}.getStr(), payload{"atMs"}.getInt(-1), payload{"durationMs"}.getInt(-1),
    payload{"wake"}.getBool(), payload{"claimed"}.getBool(), payload.isInt("level"), payload{"level"}.getInt(),
    origin, now, output)

proc buttonsHeld*(state: InputState): int =
  for key in state.buttons:
    if key.down:
      inc result

proc buttonsBusy*(state: InputState): int =
  ## Keys down plus short presses (and held-back pairs) still in their
  ## window: a `press`, `doublePress`, `triplePress` or `longPress` is still
  ## to come. A host keeps
  ## ticking while a tap waits, so its `press` arrives on time.
  state.buttons.len

proc isStr(payload: JsonNode, key: string): bool =
  let node = payload{key}
  not node.isNil and node.kind == JString

# ----------------------------------------------------------------- positions

proc clampX(state: InputState, x: int): int =
  if state.width > 0: max(0, min(state.width - 1, x)) else: max(0, min(PointerWireMax, x))

proc clampY(state: InputState, y: int): int =
  if state.height > 0: max(0, min(state.height - 1, y)) else: max(0, min(PointerWireMax, y))

proc wireToScene(state: InputState, wireX, wireY: int): (int, int) =
  ## The 0..PointerWireMax wire position across the panel as a scene pixel.
  if state.panelWidth > 0 and state.panelHeight > 0:
    let point = pointerToScenePoint(wireX, wireY, state.panelWidth, state.panelHeight, state.rotate, state.flip)
    (point.x, point.y)
  else:
    (state.clampX(wireX), state.clampY(wireY))

proc pointerTypeName(kind: int): string =
  case kind
  of ord(dptTouch): "touch"
  of ord(dptPen): "pen"
  else: "mouse"

# ------------------------------------------------------------------ pointers

proc findPointer(state: InputState, id: int): int =
  for index in 0 ..< state.pointers.len:
    if state.pointers[index].id == id:
      return index
  -1

proc pointer(state: var InputState, id: int, pointerType: string, origin: EventOrigin): ptr PointerRecord =
  var index = state.findPointer(id)
  if index < 0:
    index = state.pointers.len
    state.pointers.add(PointerRecord(id: id, x: state.cursorX, y: state.cursorY,
      pointerType: (if pointerType.len > 0: pointerType else: "mouse"), origin: origin, pairedWith: -1))
  result = addr state.pointers[index]
  if pointerType.len > 0:
    result.pointerType = pointerType
  result.origin = origin

proc pointerEvent(rec: PointerRecord, name: string, origin: EventOrigin, buttons = false): InputDelivery =
  ## Every pointer and gesture payload: where, which pointer, what kind; a
  ## move, a press and a release also say which buttons are held and when
  ## they were seen (`atMs`, ms on the host's monotonic clock: the driver's
  ## stamp where it gave one), so a reader that times a finger times the
  ## glass, not the queue. A box let go glides by the finger's speed
  ## (ui/glide.nim): an ESP32 delivers its touch reports between renders,
  ## and timed at delivery a quick flick read as no speed at all (cloud-w
  ## and the SenseCAP, 2026-12-02).
  let payload = newJObject()
  payload["x"] = %rec.x
  payload["y"] = %rec.y
  payload["pointerId"] = %rec.id
  payload["pointerType"] = %rec.pointerType
  if buttons:
    payload["buttons"] = %rec.buttons
    payload["atMs"] = %(rec.seen.ticks div 1_000_000)
  InputDelivery(name: name, origin: origin, payload: payload)

proc pressEvent(rec: PointerRecord, name: string, origin: EventOrigin, button: int): InputDelivery =
  result = pointerEvent(rec, name, origin, buttons = true)
  result.payload["button"] = %button

proc moveCursorTo(state: var InputState, x, y: int, now: MonoTime) =
  state.cursorX = state.clampX(x)
  state.cursorY = state.clampY(y)
  state.cursorMovedAt = now
  state.cursorEverMoved = true

proc place(state: var InputState, rec: ptr PointerRecord, x, y: int) =
  ## The pointer is here now — from a move, or the position a press or a
  ## release carries. A held pointer that got this far from where it went down
  ## has moved, whichever event said so: a `pointerUp` far from its down is a
  ## swipe, not a tap.
  rec.x = state.clampX(x)
  rec.y = state.clampY(y)
  if rec.down and not rec.moved and (abs(rec.x - rec.downX) > GestureTapSlopPx or
      abs(rec.y - rec.downY) > GestureTapSlopPx):
    rec.moved = true
  # The cursor follows every pointer, so a mouse picked up after a touch
  # continues from where the finger was. Only a relative mouse SHOWS it, and
  # a finger or a pen puts it away, as on a laptop with a touch screen.
  state.cursorX = rec.x
  state.cursorY = rec.y
  if rec.id != 0 and state.cursorShown:
    state.cursorShown = false
    state.cursorDirty = true

proc edgeAt(state: InputState, x, y: int): string =
  ## The edge of the screen within `GestureEdgePx` of (x, y), the nearest
  ## one in a corner; "" when there is none, or the screen is too small to
  ## spare four edge widths across. On a round screen the edge is the rim,
  ## named for the quarter it is in: a finger cannot reach the square's.
  if state.width < 4 * GestureEdgePx or state.height < 4 * GestureEdgePx:
    return ""
  if state.round:
    if insideRound(state.width, state.height, x, y, GestureEdgePx):
      return ""
    let dx = 2 * x + 1 - state.width
    let dy = 2 * y + 1 - state.height
    if abs(dx) > abs(dy):
      return (if dx < 0: "left" else: "right")
    return (if dy < 0: "top" else: "bottom")
  var best = GestureEdgePx
  for (edge, distance) in [("left", x), ("right", state.width - 1 - x), ("top", y),
                           ("bottom", state.height - 1 - y)]:
    if distance < best:
      best = distance
      result = edge

proc onKeyboard(state: InputState, x, y: int): bool =
  not state.keyboardAt.isNil and state.keyboardAt(x, y)

proc edgeTravel(rec: PointerRecord): tuple[inward, along: int] =
  ## How far a held edge press went away from its edge, and along it.
  case rec.edge
  of "left": (rec.x - rec.downX, rec.y - rec.downY)
  of "right": (rec.downX - rec.x, rec.y - rec.downY)
  of "top": (rec.y - rec.downY, rec.x - rec.downX)
  else: (rec.downY - rec.y, rec.x - rec.downX)

proc edgeSwipePx*(edge: string, width, height: int): int =
  ## How far from its edge a held press must go to be the frame's swipe:
  ## `GestureEdgeSwipePercent` of the screen across that edge, never less
  ## than `GestureSwipeMinPx` (docs/events.md "Edge swipes"; the ESP32's chirp
  ## mirrors it, fos_touch_edge_step).
  let across = if edge == "left" or edge == "right": width else: height
  max(GestureSwipeMinPx, across * GestureEdgeSwipePercent div 100)

proc releaseEdge(rec: ptr PointerRecord, output: var seq[InputDelivery]) =
  ## The held edge press is the scene's after all: its pointerDown now.
  for held in rec.edgeHeld:
    output.add(held)
  rec.edgeHeld.setLen(0)
  rec.edge = ""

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

proc pointerMoved(state: var InputState, id: int, pointerType: string, x, y: int,
                  origin: EventOrigin, now: MonoTime, output: var seq[InputDelivery],
                  passed: seq[int] = @[], stamped = false) =
  ## `passed`: where the pointer was between its last move delivered and this
  ## one (scene pixels, oldest first), from moves a queue coalesced into it.
  ## `now`: when the move was seen; `stamped` when that is the glass's own
  ## time (`atMs`) rather than its delivery.
  let rec = state.pointer(id, pointerType, origin)
  rec.seen = now
  state.place(rec, x, y)
  if rec.down and rec.edgeTaken:
    return
  if rec.down and rec.edge.len > 0:
    # Too slow to be the frame's swipe: a stroke drawn near the edge, the
    # scene's from here. A move with no stamp after a down with one (an older
    # ESP32's moves, relayed to a plane long after) cannot say how long it
    # took, and is not held to it.
    if (stamped or not rec.downStamped) and msSince(now, rec.downAt) > GestureEdgeSwipeMs:
      releaseEdge(rec, output)
  if rec.down and rec.edge.len > 0:
    let (inward, along) = edgeTravel(rec[])
    if inward >= edgeSwipePx(rec.edge, state.width, state.height) and inward > abs(along):
      # Away from the edge: the frame's swipe, and none of it the scene's.
      rec.edgeTaken = true
      rec.edgeHeld.setLen(0)
      var swipe = pointerEvent(rec[], evEdgeSwipe, origin)
      swipe.payload["edge"] = %rec.edge
      swipe.payload["direction"] = %(case rec.edge
        of "left": "right"
        of "right": "left"
        of "top": "down"
        else: "up")
      swipe.payload["startX"] = %rec.downX
      swipe.payload["startY"] = %rec.downY
      output.add(swipe)
      return
    if abs(along) <= GestureTapSlopPx or abs(along) < inward:
      return # not yet one or the other: held, the move with it
    releaseEdge(rec, output) # along the edge: a drag that happens to start there
  var moved = pointerEvent(rec[], evPointerMove, origin, buttons = true)
  if passed.len >= 2:
    let points = newJArray()
    for i in 0 ..< passed.len div 2:
      points.add(%state.clampX(passed[2 * i]))
      points.add(%state.clampY(passed[2 * i + 1]))
    moved.payload["points"] = points
  output.add(moved)

proc scaledCursorMove(state: var InputState, dx, dy: int): (int, int) =
  ## A relative move in scene pixels: the counts times the render scale, what
  ## a fraction of a pixel left carried to the next move.
  var scale = if state.cursorScale.isNil: 1.0 else: state.cursorScale()
  if scale <= 0.0 or scale.classify in {fcNan, fcInf}:
    scale = 1.0
  let fx = dx.float * scale + state.cursorCarryX
  let fy = dy.float * scale + state.cursorCarryY
  result = (int(fx), int(fy))
  state.cursorCarryX = fx - result[0].float
  state.cursorCarryY = fy - result[1].float

proc cursorMovedBy(state: var InputState, dx, dy: int, origin: EventOrigin, now: MonoTime,
                   output: var seq[InputDelivery]) =
  ## A relative mouse: the host owns the position. One count is one scene
  ## pixel times the render scale (`cursorScale`).
  let (mx, my) = state.scaledCursorMove(dx, dy)
  state.moveCursorTo(state.cursorX + mx, state.cursorY + my, now)
  if not state.cursorShown:
    state.cursorShown = true
  state.cursorDirty = true
  state.pointerMoved(0, "mouse", state.cursorX, state.cursorY, origin, now, output)

proc pair(state: var InputState, id: int) =
  ## A finger that went down while another (the scene's, unpaired) is held:
  ## the two are a pair from here, each from where it is now. A third finger
  ## is no part of it.
  let index = state.findPointer(id)
  if index < 0 or state.pointers[index].pairedWith >= 0 or state.pointers[index].pinched:
    return
  for other in state.pointers.mitems:
    if other.id != id and other.down and other.pairedWith < 0 and not other.pinched and
        not other.edgeTaken and other.edge.len == 0 and other.buttons == 1:
      other.pairedWith = id
      other.pairX = other.x
      other.pairY = other.y
      state.pointers[index].pairedWith = other.id
      state.pointers[index].pairX = state.pointers[index].x
      state.pointers[index].pairY = state.pointers[index].y
      return

proc unpair(state: var InputState, rec: ptr PointerRecord): int =
  ## The pair `rec` is in ends; the other finger's index, -1 for none.
  result = -1
  if rec.pairedWith >= 0:
    result = state.findPointer(rec.pairedWith)
    if result >= 0 and state.pointers[result].pairedWith == rec.id:
      state.pointers[result].pairedWith = -1
    else:
      result = -1
    rec.pairedWith = -1

proc addModifiers(state: InputState, payload: JsonNode) =
  ## The modifier keys held, on a press and a tap: `shift` and the rest, each
  ## only while it is down (shift+click extends a selection in a JSX field,
  ## docs/jsx-ui.md).
  if state.shift: payload["shift"] = %true
  if state.ctrl: payload["ctrl"] = %true
  if state.altLeft or state.altRight: payload["alt"] = %true
  if state.meta: payload["meta"] = %true

proc pointerDown(state: var InputState, id: int, pointerType: string, button: int,
                 origin: EventOrigin, now: MonoTime, output: var seq[InputDelivery],
                 stamped = false) =
  let rec = state.pointer(id, pointerType, origin)
  rec.seen = now
  if button >= 0 and button < 31:
    rec.buttons = rec.buttons or (1 shl button)
  var pressed = false
  if not rec.down:
    rec.down = true
    rec.downAt = now
    rec.downX = rec.x
    rec.downY = rec.y
    rec.moved = false
    rec.longPressed = false
    rec.edgeTaken = false
    rec.edgeHeld.setLen(0)
    rec.downStamped = stamped
    # The keyboard on the screen reaches the screen's edges: a finger on its
    # outer keys is typing, not swiping, and the key lights up as it goes down.
    rec.onKeys = state.onKeyboard(rec.x, rec.y)
    rec.edge = if rec.pointerType == "mouse": "" else: state.edgeAt(rec.x, rec.y)
    # On the keyboard only its bottom edge, where it is docked, stays one: a
    # swipe up from there is the frame's as anywhere (the scene switcher with
    # the keys up, the reTerminal Sticky 2026-11-23), held like any edge press
    # until it is a swipe, a tap or a drag along the edge (the space bar's).
    # The others are typing on the outer keys.
    if rec.onKeys and rec.edge != "bottom":
      rec.edge = ""
    pressed = true
  let down = pressEvent(rec[], evPointerDown, origin, button)
  state.addModifiers(down.payload)
  if rec.edgeTaken:
    return
  if pressed and rec.edge.len > 0 or rec.edgeHeld.len > 0:
    rec.edgeHeld.add(down) # an edge press: the scene's only if it is no swipe
    return
  output.add(down)
  if pressed and button == 0:
    state.pair(id)

proc pointerUp(state: var InputState, id: int, pointerType: string, button: int,
               origin: EventOrigin, now: MonoTime, output: var seq[InputDelivery]) =
  let rec = state.pointer(id, pointerType, origin)
  rec.seen = now
  if button >= 0 and button < 31:
    rec.buttons = rec.buttons and not (1 shl button)
  if rec.edgeTaken:
    # The frame's swipe: its release, and no gesture, go nowhere.
    if rec.buttons == 0:
      rec.down = false
      rec.edgeTaken = false
      rec.hasLastTap = false
    return
  if rec.edge.len > 0:
    releaseEdge(rec, output) # lifted before it was a swipe: the scene's press after all
  output.add(pressEvent(rec[], evPointerUp, origin, button))
  if not rec.down or rec.buttons != 0:
    return
  rec.down = false
  # Gestures are made of the primary button only: a right click is not a tap.
  if button != 0:
    return
  let other = state.unpair(rec)
  if other >= 0:
    let mate = addr state.pointers[other]
    if rec.moved or mate.moved:
      # The first of a pair to lift: the two moved, so they were a pinch.
      let
        span0 = hypot(float(rec.pairX - mate.pairX), float(rec.pairY - mate.pairY))
        span1 = hypot(float(rec.x - mate.x), float(rec.y - mate.y))
      var pinch = pointerEvent(rec[], evPinch, origin)
      pinch.payload["x"] = %((rec.x + mate.x) div 2)
      pinch.payload["y"] = %((rec.y + mate.y) div 2)
      pinch.payload["startX"] = %((rec.pairX + mate.pairX) div 2)
      pinch.payload["startY"] = %((rec.pairY + mate.pairY) div 2)
      pinch.payload["scale"] = %(round(span1 / max(1.0, span0) * 1000) / 1000)
      output.add(pinch)
      rec.pinched = true
      mate.pinched = true
  if rec.pinched:
    # A finger of a pinch: the pinch was its gesture.
    rec.pinched = false
    rec.hasLastTap = false
    return
  let held = msSince(now, rec.downAt)
  let dx = rec.x - rec.downX
  let dy = rec.y - rec.downY
  if rec.longPressed:
    # Delivered while held (a host that ticks) or now (one that does not).
    return
  # A key of the keyboard on the screen is typed where the finger lifts, however
  # it rolled on the way, as on a phone: at the glass's edge a finger's reported
  # position wanders further than a tap's slop while it lands and lifts.
  if not rec.moved or rec.onKeys and state.onKeyboard(rec.x, rec.y):
    if held >= GestureLongPressMs:
      var press = pointerEvent(rec[], evLongPress, origin)
      press.payload["durationMs"] = %held
      output.add(press)
      rec.hasLastTap = false
      return
    if held <= GestureTapMs:
      let tap = pointerEvent(rec[], evTap, origin)
      state.addModifiers(tap.payload)
      output.add(tap)
      if rec.hasLastTap and msSince(now, rec.lastTapAt) <= GestureDoubleTapMs and
          abs(rec.x - rec.lastTapX) <= GestureTapSlopPx and abs(rec.y - rec.lastTapY) <= GestureTapSlopPx:
        output.add(pointerEvent(rec[], evDoubleTap, origin))
        rec.hasLastTap = false
      else:
        rec.hasLastTap = true
        rec.lastTapAt = now
        rec.lastTapX = rec.x
        rec.lastTapY = rec.y
    return
  rec.hasLastTap = false
  if max(abs(dx), abs(dy)) >= GestureSwipeMinPx:
    var swipe = pointerEvent(rec[], evSwipe, origin)
    swipe.payload["direction"] = %(if abs(dx) >= abs(dy): (if dx > 0: "right" else: "left")
                                   else: (if dy > 0: "down" else: "up"))
    swipe.payload["startX"] = %rec.downX
    swipe.payload["startY"] = %rec.downY
    output.add(swipe)

proc pointerCancel(state: var InputState, id: int, origin: EventOrigin, output: var seq[InputDelivery]) =
  let index = state.findPointer(id)
  if index < 0:
    return
  let rec = addr state.pointers[index]
  # An edge press the scene never heard (held back, or the frame's) has
  # nothing for the scene to cancel.
  let heard = not rec.edgeTaken and rec.edge.len == 0
  if heard and (rec.down or rec.buttons != 0):
    output.add(pointerEvent(rec[], evPointerCancel, origin))
  rec.edge = ""
  rec.edgeHeld.setLen(0)
  rec.edgeTaken = false
  rec.down = false
  rec.buttons = 0
  rec.hasLastTap = false
  rec.pinched = false
  discard state.unpair(rec) # the other finger is one finger again

proc cancelPointers*(state: var InputState, origin: EventOrigin, output: var seq[InputDelivery],
                     deviceId = -1, mouseToo = true) =
  ## Every pointer that is down lets go: the queue dropped input between a down
  ## and its up, or a device went away (`deviceId`: only that device's
  ## pointers, and the cursor when `mouseToo`). A scene holding a drag hears it.
  var ids: seq[int]
  for rec in state.pointers:
    let id = rec.id
    if not (rec.down or rec.buttons != 0):
      continue
    if deviceId >= 0 and id != 0 and id div PointersPerDevice != deviceId:
      continue
    if id == 0 and not mouseToo:
      continue
    ids.add(id)
  for id in ids:
    state.pointerCancel(id, origin, output)
  if deviceId < 0:
    state.pointerInputLost = false
  # A mouse that went away (or lost input) takes its cursor along; the
  # next move of any mouse brings it back.
  if deviceId >= 0 and mouseToo and state.cursorShown:
    state.cursorShown = false
    state.cursorDirty = true

proc wheel(state: var InputState, deltaX, deltaY: float, origin: EventOrigin, output: var seq[InputDelivery]) =
  ## Notches, and a trackpad's fractions of one.
  let rec = state.pointer(0, "", origin)
  output.add(InputDelivery(name: evWheel, origin: origin,
    payload: %*{"deltaX": deltaX, "deltaY": deltaY, "x": rec.x, "y": rec.y}))

proc setCustomKeyboardLayout*(state: var InputState, json: string) =
  ## A frame's own layout as JSON (keyboard_tables.nim), read before the
  ## layout's own keys; "" for none. Raises a ValueError naming what is
  ## wrong, and keeps the one it had then.
  state.customLayout = customKeyboardLayout(json)

# ------------------------------------------------------------------ keyboard

proc isLetterKey(code: string): bool =
  code.len == 4 and code.startsWith("Key")

proc keyValue(state: InputState, code: string, shift, altGr: bool): string =
  ## What `code` means right now: a named key, or the layout's character under
  ## the modifiers held. "Unidentified" is the W3C's word for a key it has no
  ## name for (a gamepad button, a code the tables do not know).
  let named = keyNamedValue(code)
  if named.len > 0:
    return named
  let (base, shifted, third) = keyboardLayoutKey(state.keyboardLayout, code, state.customLayout)
  if altGr and third.len > 0:
    return third
  let upper = if isLetterKey(code): shift != state.capsLock else: shift
  if upper and shifted.len > 0:
    return shifted
  if base.len > 0:
    return base
  "Unidentified"

proc isPrintable(key: string): bool =
  key.runeLen == 1

proc trackModifier(state: var InputState, code: string, down: bool) =
  case code
  of "ShiftLeft", "ShiftRight": state.shift = down
  of "ControlLeft", "ControlRight": state.ctrl = down
  of "AltLeft": state.altLeft = down
  of "AltRight": state.altRight = down
  of "MetaLeft", "MetaRight": state.meta = down
  of "CapsLock":
    if down: state.capsLock = not state.capsLock
  else: discard

proc key(state: var InputState, down: bool, linuxCode: int, code, givenKey: string, flags: JsonNode,
         repeat: bool, origin: EventOrigin, output: var seq[InputDelivery]) =
  ## A key, whoever said it: a Linux or HID number (`linuxCode`, -1 for none)
  ## and its W3C `code`, the `key` a sender gave ("" to map it through the
  ## layout, and only then is a `textInput` made — a browser sends its own),
  ## and the sender's own modifier flags (`flags`: a preview's shift / ctrl /
  ## alt / meta; nil for a keyboard's, which the state keeps).
  let code = if code.len == 0: "Unidentified" else: code
  let repeat = down and repeat
  let ownFlags = not flags.isNil and
    (flags.hasKey("shift") or flags.hasKey("ctrl") or flags.hasKey("alt") or flags.hasKey("meta"))
  if not repeat and (not ownFlags or code != "CapsLock"):
    # A modifier key itself goes down and up whoever says so: a preview,
    # which sends its own flags with every key, holds shift for the
    # pointer's presses too (shift+click). Caps lock is its own word then.
    state.trackModifier(code, down)
  let shift = if ownFlags and flags.hasKey("shift"): flags["shift"].getBool() else: state.shift
  let ctrl = if ownFlags and flags.hasKey("ctrl"): flags["ctrl"].getBool() else: state.ctrl
  let alt = if ownFlags and flags.hasKey("alt"): flags["alt"].getBool() else: state.altLeft or state.altRight
  let meta = if ownFlags and flags.hasKey("meta"): flags["meta"].getBool() else: state.meta
  let key = if givenKey.len > 0: givenKey else: state.keyValue(code, shift, state.altRight)
  var delivered = %*{"code": code, "key": key, "shift": shift, "ctrl": ctrl, "alt": alt, "meta": meta}
  if down:
    delivered["repeat"] = %repeat
  if linuxCode >= 0:
    delivered["linuxCode"] = %linuxCode
  output.add(InputDelivery(name: (if down: evKeyDown else: evKeyUp), origin: origin, payload: delivered))
  # Left Alt is a shortcut, right Alt (AltGr) the layout's third level.
  let altShortcut = if ownFlags: alt and not state.altRight else: state.altLeft
  if down and givenKey.len == 0 and isPrintable(key) and not (ctrl or meta or altShortcut):
    output.add(InputDelivery(name: evTextInput, origin: origin, payload: %*{"text": key}))

proc keyFromPayload(state: var InputState, name: string, payload: JsonNode,
                    origin: EventOrigin, output: var seq[InputDelivery]) =
  ## A key as a preview, an HTTP request or a scene says it: W3C `code` and
  ## `key` when it knows them, the flags it knows. What it leaves out is
  ## filled in by `key`.
  var linuxCode = -1
  var code = payload{"code"}.getStr()
  if payload.isInt("code"):
    # The 2026.9.21 payload: `key` was the Linux name, `code` its number.
    linuxCode = payload["code"].getInt()
    code = linuxKeyCode(linuxCode)
  elif payload.isInt("linuxCode"):
    linuxCode = payload["linuxCode"].getInt()
    if code.len == 0:
      code = linuxKeyCode(linuxCode)
  let given = payload{"key"}.getStr()
  state.key(name == evKeyDown, linuxCode, code, (if given.startsWith("KEY_"): "" else: given), payload,
    payload{"repeat"}.getBool(), origin, output)

# ------------------------------------------------------------------- entries

proc pointerInput(state: var InputState, down: int, id: int, pointerType: string, position: bool,
                  wireX, wireY: int, trail: openArray[int32], button: int, atMs: int64,
                  origin: EventOrigin, now: MonoTime, output: var seq[InputDelivery]) =
  ## A pointer's move (`down` 0), press (1) or release (2), from either door:
  ## where it is on the wire when it says (`position`), the positions a queue
  ## coalesced into a move (`trail`, wire, oldest first), when the device saw
  ## it (`atMs`, -1 when it does not say: timed now).
  let stamped = atMs >= 0
  let at = if stamped: seenAt(atMs, now) else: now
  let rec = state.pointer(id, pointerType, origin)
  if down == 0:
    if position:
      let (x, y) = state.wireToScene(wireX, wireY)
      var passed: seq[int]
      for i in 0 ..< min(trail.len, 2 * MovePointsMax) div 2:
        let (px, py) = state.wireToScene(trail[2 * i].int, trail[2 * i + 1].int)
        passed.add px
        passed.add py
      state.pointerMoved(id, rec.pointerType, x, y, origin, at, output, passed, stamped = stamped)
    else:
      state.pointerMoved(id, rec.pointerType, rec.x, rec.y, origin, now, output)
    return
  if position:
    let (x, y) = state.wireToScene(wireX, wireY)
    state.place(rec, x, y)
  if down == 1:
    # Timed as a button edge is: an ESP32 delivers the glass's reports
    # between renders, so a release waits out the render its press caused,
    # and a 100 ms tap on a 1 s render was a long press timed from `now`.
    state.pointerDown(id, rec.pointerType, button, origin, at, output, stamped = stamped)
  else:
    state.pointerUp(id, rec.pointerType, button, origin, at, output)

proc applyInput*(state: var InputState, event: InputEvent, origin: EventOrigin,
                 now: MonoTime, output: var seq[InputDelivery]) =
  ## One input event a device of the frame made (input_event.nim) -> the events
  ## it means. The rules are the JSON door's (`applyNamedInput`): a device
  ## that says when it saw an edge (`ifStamped`) has it timed from there.
  let pointerType = pointerTypeName(event.pointerType.int)
  let stamped = ifStamped in event.flags
  case event.id
  of eiPointerMove, eiPointerDown, eiPointerUp:
    if ifRelative in event.flags:
      state.cursorMovedBy(event.x.int, event.y.int, origin, now, output)
    else:
      let down = if event.id == eiPointerMove: 0 elif event.id == eiPointerDown: 1 else: 2
      state.pointerInput(down, event.pointerId.int, pointerType,
        ifPosition in event.flags, event.x.int, event.y.int, event.trail, event.button.int,
        (if stamped: event.atMs else: -1), origin, now, output)
  of eiPointerCancel:
    if event.pointerId < 0:
      state.cancelPointers(origin, output, deviceId = event.deviceId.int,
        mouseToo = event.pointerType.int == ord(dptMouse))
    else:
      discard state.pointer(event.pointerId.int, pointerType, origin)
      state.pointerCancel(event.pointerId.int, origin, output)
  of eiWheel:
    # x, y are the notches here: a wheel is at the cursor.
    state.wheel(event.x.float, event.y.float, origin, output)
  of eiKeyDown, eiKeyUp:
    state.key(event.id == eiKeyDown, event.code.int, linuxKeyCode(event.code.int), "", nil,
      ifRepeat in event.flags, origin, output)
  of eiGpio, eiButton:
    let action =
      if event.id == eiGpio: (if event.action == 0: "down" elif event.action == 1: "up" else: "")
      elif event.action >= 0 and event.action.int < ButtonActions.len: ButtonActions[event.action]
      else: ""
    state.button(if event.id == eiGpio: evGpio else: evButton, event.code.int, event.label, event.role, action,
      (if stamped: event.atMs.int else: -1), -1, ifWake in event.flags, ifClaimed in event.flags,
      ifLevel in event.flags, event.action.int, origin, now, output)
  else:
    discard

proc applyDriverInput*(state: var InputState, event: DriverInputEvent, origin: EventOrigin,
                       now: MonoTime, output: var seq[InputDelivery], trail: seq[int32] = @[]) =
  ## One struct from a Linux input driver (frameos/driver_abi). `trail`: the
  ## wire positions of the absolute moves coalesced into it.
  var input = inputFromDriver(event)
  input.trail = trail
  state.applyInput(input, origin, now, output)

proc pointerFromPayload(state: var InputState, payload: JsonNode, origin: EventOrigin): (int, string) =
  ## The pointer a JSON pointer event is about, its position applied.
  let id = payload{"pointerId"}.getInt(0)
  let pointerType = payload{"pointerType"}.getStr()
  let rec = state.pointer(id, pointerType, origin)
  if payload.isInt("x") and payload.isInt("y"):
    let (x, y) = state.wireToScene(payload["x"].getInt(), payload["y"].getInt())
    state.place(rec, x, y)
  (id, rec.pointerType)

proc applyNamedPointerOrKey(state: var InputState, name: string, payload: JsonNode, origin: EventOrigin,
                            now: MonoTime, output: var seq[InputDelivery]): bool =
  case name
  of evPointerMove, evMouseMove, evPointerDown, evMouseDown, evPointerUp, evMouseUp:
    let id = payload{"pointerId"}.getInt(0)
    if name in [evPointerMove, evMouseMove] and id == 0 and
        (payload.isInt("movementX") or payload.isInt("movementY")):
      # A relative mouse that says how far it went, not where it is (the
      # ESP32's Bluetooth mouse relayed to a plane, docs/events.md "Pointer"):
      # the cursor's.
      state.cursorMovedBy(payload{"movementX"}.getInt(0), payload{"movementY"}.getInt(0), origin, now, output)
      return true
    # The positions of the moves a queue coalesced into this one, on the wire
    # too (event_loop.enqueue). Timed by the device's stamp where it has one
    # (`atMs`): an ESP32 delivers its touch queue between renders, and a quick
    # swipe read at delivery would be a slow one (an edge swipe has a time limit).
    var trail: seq[int32]
    let points = payload{"points"}
    if not points.isNil and points.kind == JArray:
      for i in 0 ..< min(points.len, 2 * MovePointsMax) div 2:
        if points[2 * i].kind == JInt and points[2 * i + 1].kind == JInt:
          trail.add points[2 * i].getInt().int32
          trail.add points[2 * i + 1].getInt().int32
    let down = if name in [evPointerMove, evMouseMove]: 0 elif name in [evPointerDown, evMouseDown]: 1 else: 2
    state.pointerInput(down, id, payload{"pointerType"}.getStr(), payload.isInt("x") and payload.isInt("y"),
      payload{"x"}.getInt(), payload{"y"}.getInt(), trail, payload{"button"}.getInt(0), stampOf(payload),
      origin, now, output)
  of evPointerCancel:
    let id = payload{"pointerId"}.getInt(0)
    discard state.pointer(id, payload{"pointerType"}.getStr(), origin)
    state.pointerCancel(id, origin, output)
  of evWheel:
    if payload.isInt("x") and payload.isInt("y"):
      discard state.pointerFromPayload(payload, origin)
    state.wheel(payload{"deltaX"}.getFloat(), payload{"deltaY"}.getFloat(), origin, output)
  of evTap, evDoubleTap, evLongPress, evSwipe, evEdgeSwipe, evPinch:
    # Injected, not made here: the position is converted, the rest passes.
    let (id, pointerType) = state.pointerFromPayload(payload, origin)
    let rec = state.pointers[state.findPointer(id)]
    var delivered = copy(payload)
    delivered["x"] = %rec.x
    delivered["y"] = %rec.y
    delivered["pointerId"] = %id
    delivered["pointerType"] = %pointerType
    output.add(InputDelivery(name: name, origin: origin, payload: delivered))
  of evKeyDown, evKeyUp:
    state.keyFromPayload(name, payload, origin, output)
  of evTextInput:
    output.add(InputDelivery(name: name, origin: origin, payload: %*{"text": payload{"text"}.getStr()}))
  else:
    return false
  true

proc mayLongPress(rec: PointerRecord): bool =
  ## Held, and nothing yet but a press: time makes a `longPress` of it.
  rec.down and not rec.edgeTaken and not rec.moved and not rec.longPressed and rec.pairedWith < 0 and not rec.pinched

proc tickPointers(state: var InputState, now: MonoTime, output: var seq[InputDelivery]) =
  for rec in state.pointers.mitems:
    if rec.mayLongPress and msSince(now, rec.downAt) >= GestureLongPressMs:
      if rec.edge.len > 0:
        releaseEdge(addr rec, output) # held still at the edge: the scene's long press
      rec.longPressed = true
      rec.hasLastTap = false
      var press = pointerEvent(rec, evLongPress, rec.origin)
      press.payload["durationMs"] = %msSince(now, rec.downAt)
      output.add(press)
  if state.cursorShown and msSince(now, state.cursorMovedAt) >= CursorHideMs:
    state.cursorShown = false
    state.cursorDirty = true

proc cursorVisible*(state: InputState): bool =
  ## Whether the host should draw the cursor: a relative mouse moved it lately.
  state.cursorShown

proc takeCursorDirty*(state: var InputState): bool =
  result = state.cursorDirty
  state.cursorDirty = false

proc cursorSpace*(state: InputState): (int, int) =
  ## The scene's size in pixels: what `cursorX` / `cursorY` are positions in.
  (state.width, state.height)

proc pointersDown*(state: InputState): int =
  ## How many pointers are held: what a host asks to know whether to tick.
  for rec in state.pointers:
    if rec.down:
      inc result

proc waitsOnTime*(state: InputState): bool =
  ## Whether a `tick` soon has something to make: a key or a pointer on its
  ## way to its `longPress`, a short press in its double-press window. Whoever
  ## pressed it (a pin, a Bluetooth mouse, HTTP, the cloud, the console), and
  ## no longer once the `longPress` is out: a pointer whose `up` never comes
  ## costs a host that sleeps between ticks nothing.
  for rec in state.pointers:
    if rec.mayLongPress:
      return true
  for key in state.buttons:
    if not key.down or not (key.longPressed or key.twice or (key.chord and state.chordDone)):
      return true

proc applyNamedInput*(state: var InputState, name: string, payload: JsonNode, origin: EventOrigin,
                      now: MonoTime, output: var seq[InputDelivery]): bool =
  ## An input event as JSON — from the preview, an HTTP request, a schedule, a
  ## scene, or an older driver — under its new name or an old one. Positions
  ## on the wire are 0..PointerWireMax across the panel (docs/events.md); a
  ## payload without one is at the pointer's last position. False when `name`
  ## is not an input event this module makes: the caller delivers it as it is.
  if name == evGpio or name == evButton:
    state.buttonFromPayload(name, payload, origin, now, output)
    return true
  if eventPolicy(name).device == edMotion:
    # The frame's accelerometer (docs/accelerometer.md): the firmware made
    # the gesture already, so it is delivered as it came, through the maps
    # and to a scene only when it listens, as any input is.
    output.add(InputDelivery(name: name, payload: payload, origin: origin))
    return true
  state.applyNamedPointerOrKey(name, payload, origin, now, output)

proc tick*(state: var InputState, now: MonoTime, output: var seq[InputDelivery]) =
  ## Time passing: a pointer or a button held long enough is a `longPress`,
  ## a short button press whose double-press window closed is a `press`, a
  ## cursor nobody moved hides. A host calls this between events, never on
  ## one's way in: an edge that was seen earlier (`atMs`) advances the state
  ## to its own time. A host that cannot tick (the ESP32 in a render) gets a
  ## long press at its next tick or edge (a pointer's on release), and a
  ## button's `press` the same.
  state.tickPointers(now, output)
  state.tickButtons(now, output)
