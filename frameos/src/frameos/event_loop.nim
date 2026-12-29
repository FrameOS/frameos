## The scene event dispatcher: one piece of Nim that the Linux runner, the ESP32
## runtime and the wasm preview all compile, so an event means the same thing on
## each of them. docs/events.md is the spec, docs/events-contract.json the
## tables, docs/event-fixtures.json (`dispatcher`) the cases this is held to.
##
## What it owns:
## - the **envelope**: every message carries the origin its producer's entry
##   point stamped on it (never anything read from the payload), and the
##   contract's allow-list is asked here, of every origin, once;
## - the **command/event split**: a device command becomes a `RuntimeCommand`
##   for the host and is never delivered to a scene; `render`,
##   `setCurrentScene`, `sceneSwitcher`, `turnOn` / `turnOff` are asked of
##   the host;
## - **queued delivery**: what a handler dispatches is appended and delivered
##   after the run that dispatched it, on every host;
## - the **render rule**: the contract's `renderAfter`, applied once the queue
##   has drained;
## - **input**: what a person did goes through `input_state.nim` — the one
##   pointer position, the cursor, the modifiers, the layout, the gestures — and
##   a scene hears each event under its name and its old names (the contract's
##   aliases), only when it listens for it.
##
## **The rules are C** (dispatch/fos_dispatch.c, one file every host compiles;
## docs/greenfield.md step 5.5): the two lanes and their order, what a full
## lane lets go of, which queued event a newer one replaces, the fate a waiting
## caller hears, the render owed, and what input comes to on a dark or a
## locked screen. A new rule over an event's name, origin and numbers is a
## case there. This module is its Nim side: the envelopes (a payload is JSON, a
## target a scene), the event maps, the built-in scenes and everything asked
## of a host.
##
## What a host supplies is `EventHost` and nothing else. A loop belongs to one
## thread — the runner's on Linux, the only one there is elsewhere. On Linux
## other threads reach it through `channels.eventChannel`, which the runner
## empties into `enqueue`.

import std/[hashes, json, monotimes, options, os, strutils, tables]
import ./events
import ./event_log
import ./types
import ./driver_abi
import ./input_event
import ./input_state
import ./event_map
import ./layout_choice
import ./scene_rhythm
import ./render_scale
import ./frame_settings_hooks
import ./frame_keys
from ./ui/events as uiEvents import uiTimerDue, uiTimersPending, uiGlideDue

export events, input_event
export input_state.InputState, input_state.cursorVisible, input_state.takeCursorDirty, input_state.cursorSpace,
  input_state.cursorX, input_state.cursorY, input_state.pointersDown, input_state.buttonsHeld,
  input_state.buttonsBusy, input_state.waitsOnTime
export uiTimersPending, uiGlideDue

const dispatchDir = currentSourcePath().parentDir / "dispatch"
{.passC: "-I" & dispatchDir.}
{.compile: "dispatch/fos_dispatch.c".} # the firmware's CMake has it of its own (components/frameos_nim)
# `nim c -r` looks for changes in Nim files alone: after one in the C, compile
# without `-r` (testament does) or it runs the binary it had.

const
  LockedSleepSeconds* = 86400.0
    ## What a locked frame's picture says of its next render: a day away.
    ## Nothing is drawn sooner but what something asks for (screen_lock.nim).
  DefaultLaneCapacity* = 256
  ## Events one `drain` call delivers before it returns with the rest still
  ## queued. A scene whose handler re-dispatches its own event never empties the
  ## queue; the hosts are one thread (or one task) each, so the loop has to hand
  ## it back for the frame to render at all.
  DefaultDrainBudget* = 32

type
  LockIcons* = enum
    ## When a locked screen shows its marks, the tabs beside the keys that
    ## unlock it and the padlock (the `screenLock` payload's `icons`).
    liAlways ## with the lock's picture, for as long as it is locked
    liTouch  ## for `LockHintMs` after a key or a touch at the frame
    liNever

  CEvent {.importc: "fos_event_t", header: "fos_dispatch.h".} = object
    next: ptr CEvent
    seq: uint64
    pointer_id: int
    id, origin, flags: uint8

  CLane {.importc: "fos_lane_t", header: "fos_dispatch.h".} = object
    first: ptr CEvent
    count: int32

  CDispatch {.importc: "fos_dispatch_t", header: "fos_dispatch.h".} = object
    lane: array[2, CLane] ## main, then input
    last_pull: int64
    capacity, dropped, host_runs: int32
    lost: ptr bool ## the input state's `pointerInputLost`
    draining, render_wanted, display_on, dimmed, locked, lock_stale, hint_wanted: bool
    lock_icons: uint8 ## `LockIcons`

  EventEnvelope* = ref object
    ## One event on its way. It begins with what the rules read of it
    ## (dispatch/fos_dispatch.h): its id (its place in the contract,
    ## `eiCustom` for a scene's own), the origin its producer's entry point
    ## stamped on it, its order of arrival, and whether a render dispatched
    ## it (`id`, `origin`, `seq`, `fromRender` below). A lane holds a
    ## reference of its own to each event that waits in it.
    c: CEvent
    name*: string     ## its name, for a log line and a custom event; "" when `hasInput` (`nameOf`)
    payload*: JsonNode
    target*: Option[SceneId]
    tMono*: MonoTime  ## when it arrived
    # What a device of the frame made, as values (input_event.nim): a Linux
    # driver's struct, the ESP32's touch, keys and Bluetooth.
    # No JSON until a listener wants it (input_state.applyInput). A lane holds
    # what is queued, not its capacity: a drag coalesces into one event.
    input*: InputEvent ## the message when `hasInput`, and `payload` nil

  EventHost* = object
    ## The four things a host does for the dispatcher…
    requestRender*: proc ()
    selectScene*: proc (payload: JsonNode): bool
      ## `setCurrentScene`: switch (close, init, open — the host's lifecycle),
      ## or apply `state` when the scene named is the one showing. False when
      ## nothing changed: no such scene, or the one showing and no state for it.
    displayPower*: proc (on: bool)
    screenLocked*: proc (locked: bool)
      ## The screen was locked or unlocked just now (docs/buttons.md "The
      ## screen lock"), before the render that shows it: a light goes out with
      ## it, and a host that sleeps reads what the sleep needs off the loop
      ## (`lockWakes`, `lockRule`). nil: nothing here goes with the lock.
    runtimeCommand*: proc (command: RuntimeCommand, payload: JsonNode)
    ## …and how it reaches a scene: the instance an event goes to (nil when
    ## there is none yet) and one run of it.
    sceneFor*: proc (target: Option[SceneId]): FrameScene
    runScene*: proc (scene: FrameScene, event: string, payload: JsonNode)
    sceneListens*: proc (scene: FrameScene, event: string): bool
      ## Whether the scene has a listener for `event`. Input is delivered only
      ## then — its payload is built at delivery, and a scene with no pointer
      ## listeners should cost nothing per motion report. nil: always deliver.
    sceneOrder*: proc (): seq[SceneId]
      ## The frame's scene list in the control plane's order, for a
      ## `setCurrentScene` that says `direction` (`next` / `prev`) instead of
      ## a `sceneId`. nil, or an empty list: no such switch is possible here.
    sceneCategory*: proc (sceneId: SceneId, at: int): string
      ## The category of the scene at place `at` of `sceneOrder`, by its name,
      ## "" for none: a direction walks the list as the scene list shows it
      ## (`walkedTo`). nil: no scene has one.
    showing*: proc (): Option[SceneId]
      ## The scene the frame shows, by its id, when `sceneFor` has no
      ## instance of it: one that failed to start (an app this runtime does
      ## not have, an init that throws) is still where a `direction` walks
      ## from. nil: nothing more than `sceneFor` knows.
    keyboardAt*: proc (x, y: int): bool
      ## Whether the showing scene's keyboard on the screen is under (x, y),
      ## in scene pixels: a press there is a key, never an edge swipe
      ## (input_state.nim). nil: no keyboard, ever.
    tapNoScene*: proc (x, y: int): bool
      ## A tap with no scene to take it: the buttons of the status screen an
      ## ESP32 with no scene shows (frameos/status_buttons.nim). nil: none.
    log*: proc (entry: JsonNode)
    secretFields*: proc (): seq[string]
      ## The names of every field the frame's scenes mark `secret`, whose
      ## values the log never says (event_log.nim). nil: the ones a payload
      ## declares itself, alone.
    holdsScene*: proc (sceneId: string): bool
      ## Whether `secretFields` counts this scene's ("" for a switch that
      ## names none). For one it does not (on an ESP32 a scene is on flash
      ## until it shows) the log says none of the values sent to it. nil: all.

  EventLoop* = ref object of RootObj
    host*: EventHost
    frameConfig*: FrameConfig
    # The lanes, the fate a caller waits for, the render owed, the display's
    # power as far as the dispatcher asked for it, the screen lock and the
    # keys and touches that woke a dark screen: dispatch/fos_dispatch.h.
    c: CDispatch
    inputState*: InputState
    lockKeys*: JsonNode ## where the keys that unlock it sit: the `screenLock` payload's `keys`
    lockScene*: string
      ## The lock screen: the scene whose picture a locked frame shows (the
      ## payload's `scene`). "": the scene it was locked on, faded.
    lockRule*: int
      ## Which rule of the frame's map it is locked by, -1 for none (the API,
      ## a scene's map) and while it is not locked: what a host whose sleep
      ## ends its runtime (an ESP32's deep sleep) hands back to `restoreLock`
      ## at the wake.
    lockRuleSeen: int ## the rule of the frame's map that last emitted `screenLock` (`mapped`)
    lockSerial*: int ## counts the locks and unlocks: a host's kept lock picture is one lock's

  GateCall = object
    ## What the gate's questions are asked of (fos_dispatch_host.h).
    loop: EventLoop
    delivery: ptr InputDelivery

const
  ## What the gate reads of an event: fos_dispatch_field_t.
  GateFields = ["label", "code", "key", "action", "pin", "pointerId"]

{.push header: "fos_dispatch.h".}
var
  flagFromRender {.importc: "FOS_EVENT_FROM_RENDER", nodecl.}: uint8
  flagPreprocessed {.importc: "FOS_EVENT_PREPROCESSED", nodecl.}: uint8
  flagValues {.importc: "FOS_EVENT_VALUES", nodecl.}: uint8
  flagRelative {.importc: "FOS_EVENT_RELATIVE", nodecl.}: uint8
  flagPosition {.importc: "FOS_EVENT_POSITION", nodecl.}: uint8
  gateSkip {.importc: "FOS_GATE_SKIP", nodecl.}: cint
  gateWake {.importc: "FOS_GATE_WAKE", nodecl.}: cint
  gateHint {.importc: "FOS_GATE_HINT", nodecl.}: cint
  LockHintMs* {.importc: "FOS_DISPATCH_LOCK_HINT_MS", nodecl.}: int
    ## How long a locked screen's marks stay after a key or a touch brought
    ## them (`icons: "touch"`).
proc fos_dispatch_init(d: ptr CDispatch, capacity: cint, lost: ptr bool) {.importc.}
proc fos_dispatch_reset(d: ptr CDispatch) {.importc.}
proc fos_dispatch_latest(d: ptr CDispatch, input: bool, id, origin, flags: cint, pointerId: int): ptr CEvent {.importc.}
proc fos_dispatch_stamp(d: ptr CDispatch, event: ptr CEvent) {.importc.}
proc fos_dispatch_put(d: ptr CDispatch, event: ptr CEvent, input, pointer: bool): ptr CEvent {.importc.}
proc fos_dispatch_next(d: ptr CDispatch): ptr CEvent {.importc.}
proc fos_dispatch_done(d: ptr CDispatch, event: ptr CEvent, ok: bool) {.importc.}
proc fos_dispatch_waits(d: ptr CDispatch, id: cint): bool {.importc.}
proc fos_dispatch_watch(d: ptr CDispatch): cint {.importc.}
proc fos_dispatch_watched(d: ptr CDispatch, droppedBefore: cint): bool {.importc.}
proc fos_dispatch_gate_begin(d: ptr CDispatch) {.importc.}
proc fos_dispatch_gate(d: ptr CDispatch, call: ptr GateCall, id: cint, atFrame: bool): cint {.importc.}
proc fos_dispatch_woke(d: ptr CDispatch) {.importc.}
proc fos_dispatch_gate_end(d: ptr CDispatch) {.importc.}
proc fos_dispatch_pull(d: ptr CDispatch, top: bool, now: int64): bool {.importc.}
proc fos_dispatch_take_render(d: ptr CDispatch): bool {.importc.}
proc fos_dispatch_lock(d: ptr CDispatch, locked: bool, icons: cint) {.importc.}
proc fos_dispatch_hint(d: ptr CDispatch, now: int64) {.importc.}
proc fos_dispatch_hint_left(d: ptr CDispatch, now: int64): int64 {.importc.}
proc fos_dispatch_marks_shown(d: ptr CDispatch, now: int64): bool {.importc.}
proc fos_dispatch_take_marks(d: ptr CDispatch, now: int64): bool {.importc.}
{.pop.}

proc taken(event: ptr CEvent): EventEnvelope =
  ## An event the lanes let go of (nil for none), with the reference they
  ## held: it is the caller's now.
  cast[ptr pointer](addr result)[] = event

when not defined(frameosEmbedded):
  # A loop that goes with events still in its lanes (a test's; a frame's
  # lives as long as its runtime) lets them go.
  proc `=destroy`(d: CDispatch) =
    while not taken(fos_dispatch_next(addr d)).isNil:
      discard

proc id*(envelope: EventEnvelope): EventId = cast[EventId](envelope.c.id)
proc origin*(envelope: EventEnvelope): EventOrigin = cast[EventOrigin](envelope.c.origin)
proc fromRender*(envelope: EventEnvelope): bool = (envelope.c.flags and flagFromRender) != 0
  ## Dispatched by a render (or an `init` / `open` / `close`), or by a handler of such an event.
proc preprocessed*(envelope: EventEnvelope): bool = (envelope.c.flags and flagPreprocessed) != 0
  ## Already through input_state (a tick's longPress): delivered as it is.
proc hasInput*(envelope: EventEnvelope): bool = (envelope.c.flags and flagValues) != 0
  ## `input` is the message and `payload` nil.

proc nameOf(envelope: EventEnvelope): string =
  ## Its name: what a device made as values carries none until a log line
  ## wants it.
  if envelope.hasInput: inputEventName(envelope.id) else: envelope.name

proc newEnvelope(id: EventId, name: string, payload: JsonNode, origin: EventOrigin, target: Option[SceneId],
                 fromRender = false): EventEnvelope =
  result = EventEnvelope(name: name, payload: payload, target: target)
  result.c.id = ord(id).uint8
  result.c.origin = ord(origin).uint8
  if fromRender:
    result.c.flags = flagFromRender

proc laneCapacity*(loop: EventLoop): int = loop.c.capacity.int
  ## How many events each lane holds before it drops one.
proc `laneCapacity=`*(loop: EventLoop, capacity: int) = loop.c.capacity = cast[int32](capacity)
proc dropped*(loop: EventLoop): int = loop.c.dropped.int
  ## Events refused because a lane was full; the host reports and resets it.
proc `dropped=`*(loop: EventLoop, dropped: int) = loop.c.dropped = cast[int32](dropped)
proc displayOn*(loop: EventLoop): bool = loop.c.display_on
  ## Display power, as far as the dispatcher asked for it: `toggleScreen`
  ## flips it, and a touch or a key on a dark screen turns it back on and is
  ## the screen's, never the scene's, until it lifts.
proc `displayOn=`*(loop: EventLoop, on: bool) = loop.c.display_on = on
proc dimmed*(loop: EventLoop): bool = loop.c.dimmed
  ## The glass dimmed because nobody used the frame, as its host said
  ## (an ESP32's `dim_after_seconds`): the key or touch at the frame that
  ## brightens it goes nowhere else, as on a dark screen, and lights it here
  ## (`fos_dispatch_woke`); the host says when anything else lit it.
proc `dimmed=`*(loop: EventLoop, dimmed: bool) = loop.c.dimmed = dimmed
proc locked*(loop: EventLoop): bool = loop.c.locked
  ## The screen lock (`screenLock`, docs/buttons.md "The screen lock"): what
  ## a person does at the frame reaches nothing but the rule that unlocks it,
  ## the scene asks for no picture, and the host draws the lock's own and
  ## sleeps under it (screen_lock.nim).

{.push boundChecks: off, fieldChecks: off.}

proc put(node: JsonNode, key: string, value: JsonNode) =
  ## `node[key] = value` for an object node, without the assert json's
  ## inline `[]=` brings into every caller.
  node.fields[key] = value

{.pop.}

proc put(node: JsonNode, key, value: string) =
  node.put(key, newJString(value))

proc put(node: JsonNode, key: string, value: bool) =
  node.put(key, newJBool(value))

proc hasStatePayload*(payload: JsonNode): bool =
  ## Whether an event's payload carries a `state` object. `payload{"state"}` is
  ## nil when the key is absent, and `.kind` on that is a nil dereference: a
  ## `setCurrentScene` without state took an ESP32 down with exactly that
  ## (LoadProhibited, found on the bench 2026-09-21) — and wasm does not trap on
  ## address 1, so the preview hid it. Hosts ask this instead.
  if payload.isNil or payload.kind != JObject:
    return false
  let state = payload{"state"}
  not state.isNil and state.kind == JObject

proc shown(loop: EventLoop): FrameScene =
  ## The scene the frame shows: nil for none yet.
  if not loop.host.sceneFor.isNil:
    result = loop.host.sceneFor(none(SceneId))

proc boundIn(rules, probe: JsonNode, action: string, voice: bool): bool =
  ## `bound`'s question of one map: a rule of `action` that fits the key
  ## (`probe`), and with `voice` one that makes it `voiceChat`. By index, not
  ## `items`: that copies the rule list (a reference a rule) every call.
  if rules.isNil or rules.kind != JArray:
    return false
  for i in 0 ..< rules.elems.len:
    let rule = rules.elems[i]
    if rule{"match", "action"}.getStr() == action and (not voice or rule{"emit"}.getStr() == evVoiceChat) and
        rule.eventMapRuleMatches(evButton, probe):
      return true

proc namesPair(rules: JsonNode): bool =
  ## Whether a rule names two keys held together by their label ("DOWN+UP").
  if rules.isNil or rules.kind != JArray:
    return false
  for i in 0 ..< rules.elems.len:
    if '+' in rules.elems[i]{"match", "label"}.getStr():
      return true

proc bound(loop: EventLoop, pin: int, label, role, action: string): bool =
  ## input_state's question of the maps (`InputState.bound`). `triplePress`:
  ## a rule of the frame's event map or the showing scene's whose `match`
  ## names it and fits the key; only then does input_state hold a key's pair
  ## back for a third press. `longPress`: a rule of the frame's map that
  ## makes it `voiceChat`, the hold the ESP32 takes itself
  ## (docs/voice-chat.md).
  if pin == -1 and role.len == 0:
    # input_state's pair probe: a rule that names a pair by its label.
    let scene = loop.shown
    return (not loop.frameConfig.isNil and namesPair(loop.frameConfig.eventMap)) or
      (not scene.isNil and namesPair(scene.eventMap))
  let voice = action == "longPress"
  let probe = newJObject()
  probe.put("pin", newJInt(pin))
  probe.put("label", label)
  probe.put("role", role)
  probe.put("action", action)
  let scene = if voice: nil else: loop.shown
  (not loop.frameConfig.isNil and boundIn(loop.frameConfig.eventMap, probe, action, voice)) or
    (not scene.isNil and boundIn(scene.eventMap, probe, action, voice))

proc newEventLoop*(host: sink EventHost, frameConfig: FrameConfig,
                   laneCapacity = DefaultLaneCapacity): EventLoop =
  let loop = EventLoop(host: host, frameConfig: frameConfig, inputState: initInputState(frameConfig),
    lockRule: -1, lockRuleSeen: -1)
  fos_dispatch_init(addr loop.c, cast[cint](laneCapacity), loop.inputState.pointerInputLostFlag)
  loop.inputState.keyboardAt = loop.host.keyboardAt
  loop.inputState.bound = proc (pin: int, label, role, action: string): bool = loop.bound(pin, label, role, action)
  loop.inputState.cursorScale = proc (): float =
    # A mouse crosses a scaled UI as fast as an unscaled one: the showing
    # scene's scale, read at each relative move.
    let current = loop.shown
    effectiveRenderScale(current, loop.frameConfig)
  loop

proc pending*(loop: EventLoop): int =
  loop.c.lane[0].count.int +% loop.c.lane[1].count.int

when defined(testing):
  proc inputLaneForTest*(loop: EventLoop): seq[EventEnvelope] =
    var at = loop.c.lane[1].first
    while not at.isNil:
      result.add cast[EventEnvelope](at)
      at = at.next

proc log(loop: EventLoop, entry: JsonNode) =
  if not loop.host.log.isNil:
    loop.host.log(entry)

proc entryOf(event: string): JsonNode =
  result = newJObject()
  result.put("event", event)

proc logEvent(loop: EventLoop, name: string, origin: EventOrigin, payload: JsonNode, scene: FrameScene = nil,
              target = none(SceneId)) =
  ## An event on its way, with its payload when that may be logged at all.
  let entry = entryOf("event:" & name)
  entry.put("origin", $origin)
  if not scene.isNil:
    entry.put("sceneId", scene.id.string)
  let secrets = if loop.host.secretFields.isNil or not eventLogsPayload(name): @[]
                else: loop.host.secretFields()
  # Whose state it is: the scene the payload names, and the one it is sent to.
  # Neither is the scene showing, but for a switch: a `direction` leads to a
  # scene not worked out yet.
  var unknown = false
  if not loop.host.holdsScene.isNil and hasStatePayload(payload):
    let named = payload{"sceneId"}.getStr()
    if named.len > 0 or name == evSetCurrentScene:
      unknown = not loop.host.holdsScene(named)
    if target.isSome:
      unknown = unknown or not loop.host.holdsScene(target.get().string)
    elif named.len == 0 and name != evSetCurrentScene and not loop.host.showing.isNil:
      let showing = loop.host.showing()
      unknown = showing.isSome and not loop.host.holdsScene(showing.get().string)
  loop.log(withEventPayload(entry, name, payload, secrets, unknown))

proc logError(loop: EventLoop, name: string, e: ref Exception) =
  ## A scene's handler threw: the frame goes on.
  let entry = entryOf("event:error")
  entry.put("name", name)
  entry.put("error", e.msg)
  entry.put("stacktrace", e.getStackTrace())
  loop.log(entry)

# ------------------------------------------------------------------ enqueue

proc number(node: JsonNode, default: int): int =
  ## A payload's number as the rules take it: `default` for none, and held
  ## to an `int` where that is narrower than JSON's (an ESP32, wasm32).
  if node.isNil or node.kind != JInt: default
  else: cast[int](clamp(node.num, int.low.BiggestInt, int.high.BiggestInt))

proc put(loop: EventLoop, envelope: EventEnvelope, input, pointer: bool): bool =
  ## An event to the end of its lane (fos_dispatch_put), which takes a
  ## reference of its own. False when the lane was full and dropped it: a
  ## full lane drops the newest event and counts it, except the end of a
  ## pointer's life, which evicts the newest queued move to make room.
  GC_ref(envelope)
  let gone = fos_dispatch_put(addr loop.c, addr envelope.c, input, pointer)
  result = gone != addr envelope.c
  discard taken(gone)

proc addPoints(flat: var seq[JsonNode], payload: JsonNode) =
  ## The `points` a move carries, onto `flat`. (No closure in carryPoints: that
  ## was a block off the heap for `flat` at every move that replaced one.)
  let points = payload{"points"}
  if not points.isNil and points.kind == JArray:
    for i in 0 ..< points.len div 2:
      flat.add points[2 * i]
      flat.add points[2 * i + 1]

proc carryPoints(older, newer: JsonNode) =
  ## A move that replaces a queued one (`coalesce: latest`) carries where that
  ## one was, and what it carried, in `points` before its own (docs/events.md
  ## "Pointer"), at most MovePointsMax of them.
  let (x, y) = (older{"x"}, older{"y"})
  if x.isNil or y.isNil or x.kind != JInt or y.kind != JInt:
    return
  var flat: seq[JsonNode]
  flat.addPoints(older)
  flat.add x
  flat.add y
  flat.addPoints(newer)
  thinPoints(flat)
  newer.put("points", %flat)

# A scene's own event never coalesces: the lanes compare ids alone
# (fos_dispatch_latest), and every custom event has the one id.
static: doAssert not CustomEventPolicy.coalesceLatest

proc enqueue*(loop: EventLoop, origin: EventOrigin, name: string, payload: JsonNode,
              target = none(SceneId)) =
  ## Appends one event. The contract's `coalesce: latest` is applied here: a
  ## `mouseMove` replaces the `mouseMove` it would queue behind, so a drag that
  ## piles up while the panel refreshes costs one slot, and whatever else is
  ## queued keeps its place.
  let id = eventIdOf(name)
  let policy = eventPolicy(id)
  # A payload is a JSON object (docs/events.md). Whatever else an HTTP body or a
  # hub message held — nothing, a list, a number — reaches the hosts and the
  # scene as {}: `hasKey` on a list is not something to find out about in the
  # field.
  let payload = if payload.isNil or payload.kind != JObject: newJObject() else: payload
  let input = policy.class == ecInput
  var pointer = 0
  if policy.coalesceLatest:
    pointer = number(payload{"pointerId"}, 0)
    let last = fos_dispatch_latest(addr loop.c, input, ord(id).cint, ord(origin).cint, 0, pointer)
    if not last.isNil:
      let queued {.cursor.} = cast[EventEnvelope](last)
      if queued.target == target:
        # The positions it replaces go on in `points`, oldest first: a drawing
        # scene keeps every point of a stroke that came while it was busy.
        carryPoints(queued.payload, payload)
        queued.payload = payload
        queued.tMono = getMonoTime()
        last.flags = 0
        fos_dispatch_stamp(addr loop.c, last)
        return
  let envelope = newEnvelope(id, name, payload, origin, target)
  envelope.tMono = getMonoTime()
  envelope.c.pointer_id = pointer
  discard loop.put(envelope, input, policy.device == edPointer)

proc enqueueInput*(loop: EventLoop, origin: EventOrigin, event: sink InputEvent) =
  ## One input event a device made, as values: no JSON until a listener wants
  ## it. A motion report replaces the queued one for the same pointer, its
  ## position and the positions it carried going on in its `trail`, oldest
  ## first; a relative mouse's counts add up, so a drag the panel refresh held
  ## back lands where the hand is and not where it was a slot ago.
  if event.id notin {eiPointerMove, eiPointerDown, eiPointerUp, eiPointerCancel, eiWheel, eiKeyDown, eiKeyUp, eiGpio,
      eiButton}:
    return # no device makes it as values
  var flags = flagValues
  if ifRelative in event.flags: flags = flags or flagRelative
  if ifPosition in event.flags: flags = flags or flagPosition
  if event.id == eiPointerMove:
    let last = fos_dispatch_latest(addr loop.c, true, ord(eiPointerMove).cint, ord(origin).cint, flags.cint,
      event.pointerId)
    if not last.isNil:
      let queued {.cursor.} = cast[EventEnvelope](last)
      if (flags and last.flags and flagRelative) != 0:
        queued.input.x += event.x
        queued.input.y += event.y
        return
      var trail = move(queued.input.trail)
      trail.add queued.input.x
      trail.add queued.input.y
      trail.add event.trail
      thinPoints(trail)
      event.trail = move(trail)
      queued.input = event
      queued.tMono = getMonoTime()
      # A new place in line; what dispatched the move it stands for stays.
      let mark = last.flags and flagFromRender
      fos_dispatch_stamp(addr loop.c, last)
      last.flags = flags or mark
      return
  let envelope = newEnvelope(event.id, "", nil, origin, none(SceneId))
  envelope.tMono = getMonoTime()
  envelope.c.flags = flags
  envelope.c.pointer_id = event.pointerId
  let pointer = eventPolicy(event.id).device == edPointer
  envelope.input = event
  discard loop.put(envelope, true, pointer)

proc enqueueInput*(loop: EventLoop, origin: EventOrigin, event: DriverInputEvent) =
  ## A Linux driver's struct (driver_abi.nim).
  loop.enqueueInput(origin, inputFromDriver(event))

# ----------------------------------------------------------------- delivery

proc stateHash(scene: FrameScene): Hash =
  if scene.isNil or scene.state.isNil: 0.Hash else: hash(scene.state)

proc asleepTo(loop: EventLoop, origin: EventOrigin): bool {.inline.} =
  ## Locked, the scene sleeps under the lock's picture (docs/buttons.md "The
  ## screen lock"): what its own code asks for (a `render`, a state it sets
  ## from a timer or an answer that came) draws nothing, and the unlock draws
  ## everything. What comes from outside (the API, a plane, the schedule)
  ## draws as ever, the lock's picture again.
  loop.locked and origin == eoScene

proc runOnScene(loop: EventLoop, scene: FrameScene, name: string, payload: JsonNode,
                policy: EventPolicy, fromRender: bool, origin: EventOrigin) =
  ## One run of the scene, then the render rule for that event.
  let watchState = policy.renderAfter == raIfStateChanged and not fromRender
  let before = if watchState: stateHash(scene) else: 0.Hash
  if origin == eoHttpWrite or origin == eoScene and (policy.class == ecInput or name == evUiAction):
    # The access key speaks to scenes, never to the frame, and no press a
    # scene made up is somebody at the frame (it may open the frame page, or
    # another app, and press there): for this run the frame offers no page
    # (frame_settings_hooks.nim), so neither the frame page nor an app with
    # `frameos.frame` restarts, updates, unlinks or re-joins the frame on it.
    withholdFramePage()
    try:
      loop.host.runScene(scene, name, payload)
    finally:
      offerFramePage()
  else:
    loop.host.runScene(scene, name, payload)
  if loop.asleepTo(origin):
    return
  case policy.renderAfter
  of raAlways: loop.c.render_wanted = true
  of raIfStateChanged:
    if watchState and stateHash(scene) != before:
      loop.c.render_wanted = true
  of raNever: discard

proc mapped(loop: EventLoop, origin: EventOrigin, rules: JsonNode, scope: string, sceneId: string,
            name: string, payload: var JsonNode): bool =
  ## One event map (event_map.nim) applied to an event on its way to a
  ## scene: the frame's (`scope` "frame") or the installed scene's. False
  ## when the event goes no further: the first matching rule had an `emit`,
  ## and the event it names is now queued in its place (origin `eventMap`,
  ## which no map touches, so a rule can never feed itself). Otherwise the
  ## payload is what came, or the matching rule's rewrite. Logged with the
  ## rule's own `as` — never the payload, which for a key event is what was
  ## typed.
  if rules.isNil:
    return true
  var index = 0
  let rule = matchingEventMapRule(rules, name, payload, index)
  if rule.isNil:
    return true
  let write = rule.eventMapRuleWrites()
  let entry = entryOf("event:mapped")
  entry.put("name", name)
  entry.put("scope", scope)
  entry.put("rule", newJInt(index))
  entry.put("as", write)
  if sceneId.len > 0:
    entry.put("sceneId", sceneId)
  let emit = rule.eventMapRuleEmits()
  if emit.len > 0:
    entry.put("emit", emit)
    loop.log(entry)
    if emit == evScreenLock:
      # The lock this makes is of this rule (`lockRule`); a scene's map is no
      # place a wake finds one.
      loop.lockRuleSeen = if sceneId.len == 0: index else: -1
    # A press a scene made up presses the owner's rule with a scene's hand:
    # what no scene may send (the volume) is refused as the scene's.
    loop.enqueue(if origin == eoScene and not originMayEmit(eoScene, emit): eoScene else: eoEventMap,
      emit, copy(write))
    return false
  loop.log(entry)
  payload = applyEventMapRule(rule, payload)
  true

proc frameMapped(loop: EventLoop, origin: EventOrigin, name: string, payload: var JsonNode): bool =
  ## The frame's event map, first and without a scene: a press bound here is
  ## the frame's whatever is showing. What the map itself emitted is exempt.
  if origin == eoEventMap or loop.frameConfig.isNil:
    return true
  loop.mapped(origin, loop.frameConfig.eventMap, "frame", "", name, payload)

proc sceneMapped(loop: EventLoop, origin: EventOrigin, scene: FrameScene, name: string,
                 payload: var JsonNode): bool =
  ## The installed scene's event map, after the frame's.
  if origin == eoEventMap:
    return true
  loop.mapped(origin, scene.eventMap, "scene", scene.id.string, name, payload)

proc refused(loop: EventLoop, envelope: EventEnvelope, reason: string, sceneId = ""): bool =
  ## Logs `event:refused` (docs/events.md) and is false, so a caller can
  ## `return loop.refused(...)`. One proc: every `%*` call site is its own
  ## copy of the object-building code.
  let entry = entryOf("event:refused")
  entry.put("name", envelope.nameOf)
  entry.put("origin", $envelope.origin)
  if sceneId.len > 0:
    entry.put("sceneId", sceneId)
  entry.put("reason", reason)
  loop.log(entry)
  false

when defined(testing):
  proc backdatePullsForTest*(loop: EventLoop, ms: int) =
    ## As if the last pull were `ms` longer ago.
    loop.c.last_pull -= ms.int64 * 1_000_000

proc deliver(loop: EventLoop, envelope: EventEnvelope, policy: EventPolicy): bool =
  var payload = envelope.payload
  if not loop.frameMapped(envelope.origin, envelope.name, payload):
    return true
  let scene = loop.host.sceneFor(envelope.target)
  if scene.isNil:
    return false
  if envelope.origin notin policy.origins and (policy.class != ecCustom or
      envelope.origin notin scene.customEventOrigins.getOrDefault(envelope.name) * CustomEventDeclarableOrigins):
    return loop.refused(envelope, "undeclared", scene.id.string)
  if not loop.sceneMapped(envelope.origin, scene, envelope.name, payload):
    return true
  loop.runOnScene(scene, envelope.name, payload, policy, envelope.fromRender, envelope.origin)
  true

proc isBuiltIn(scene: FrameScene): bool =
  ## The switcher and the settings (on a desktop one a scene,
  ## `settingsWindowId`).
  not scene.isNil and (scene.id.string == SceneSwitcherId or isSceneSettings(scene.id.string))

proc switcherOpener(scene: FrameScene): string =
  ## The scene a built-in scene (the switcher, the settings) was opened from,
  ## its `state.from`; "" for any other scene (`{}` is nil-safe).
  if scene.isBuiltIn: scene.state{"from"}.getStr()
  else: ""

proc sceneOrderOf(loop: EventLoop): seq[SceneId] =
  if loop.host.sceneOrder.isNil: newSeq[SceneId]() else: loop.host.sceneOrder()

proc walkKey(category: string): string =
  ## Where a category stands among the others, as text to compare: the scene
  ## list's groups (`grouped`, system/apps/sceneSwitcher/app.tsx), "System"
  ## first, then by name with case aside, the scenes with none (or "Other")
  ## last.
  let name = category.strip()
  let lower = name.toLowerAscii()
  if lower.len == 0 or lower == "other": "2"
  elif lower == "system": "0" & name
  else: "1" & lower & "\0" & name

proc sooner(keys: seq[string], a, b: int, next: bool): bool =
  ## Whether a walk through the scenes comes by `a` before `b`, going this
  ## way, by their keys (walkKey).
  let c = cmp(keys[a], keys[b])
  if c != 0: (c < 0) == next
  else: a != b and (a < b) == next

proc walkedTo(loop: EventLoop, order: seq[SceneId], current: int, next: bool): int =
  ## The place in `order` of the scene after (`next`) or before the one at
  ## `current` (-1: none, so the first or the last), wrapping around: category
  ## by category as the scene list shows them, a category's scenes in the
  ## list's order. With no categories, the list as it is.
  var keys = newSeq[string](order.len)
  for i in 0 ..< order.len:
    keys[i] = walkKey(if loop.host.sceneCategory.isNil: "" else: loop.host.sceneCategory(order[i], i))
  var first = -1
  result = -1
  for i in 0 ..< order.len:
    if first < 0 or keys.sooner(i, first, next):
      first = i
    if current >= 0 and keys.sooner(current, i, next) and (result < 0 or keys.sooner(i, result, next)):
      result = i
  if result < 0:
    result = first

proc selectScene(loop: EventLoop, envelope: EventEnvelope): bool =
  ## `setCurrentScene`: by `sceneId`, or by `direction` through the host's
  ## scene order, by category (`walkedTo`: `next` / `prev` of the scene
  ## showing, wrapping around; the first or last when nothing is). While the
  ## scene switcher shows, a direction is its `forward` / `back` instead (the highlight a screenful of
  ## tiles on or back): the swipe or the key that walks the scenes walks the
  ## tiles there. While the scene
  ## settings show, the scene they were opened from is the one a direction
  ## walks from. False when nothing could switch: a direction the contract
  ## does not know, or a frame with no scene list.
  var payload = envelope.payload
  if payload{"sceneId"}.getStr().len == 0:
    let direction = payload{"direction"}.getStr()
    if direction.len > 0:
      if direction notin SceneDirections:
        return loop.refused(envelope, "direction")
      let current = loop.shown
      if not current.isNil and current.id.string == SceneSwitcherId:
        # Said with its direction: a plain `back` there is the way out.
        let heard = newEnvelope(if direction == "next": eiForward else: eiBack,
          if direction == "next": evForward else: evBack, newJObject(), envelope.origin, envelope.target,
          envelope.fromRender)
        heard.payload.put("direction", direction)
        return loop.deliver(heard, eventPolicy(heard.id))
      let order = loop.sceneOrderOf()
      if order.len == 0:
        return loop.refused(envelope, "noSceneOrder")
      let opener = switcherOpener(current)
      var index = if opener.len > 0: order.find(SceneId(opener))
        elif not current.isNil: order.find(current.id)
        else: -1
      if opener.len == 0 and current.isNil and not loop.host.showing.isNil:
        # A scene that failed to start: no instance, still where the walk is.
        let shown = loop.host.showing()
        if shown.isSome: index = order.find(shown.get())
      index = loop.walkedTo(order, index, direction == "next")
      payload = if payload.isNil or payload.kind != JObject: newJObject() else: copy(payload)
      payload["sceneId"] = %order[index].string
  loop.host.selectScene(payload)

{.push boundChecks: off, fieldChecks: off.}

proc settingsOf*(scene: FrameScene, state: JsonNode) =
  ## What the settings panel shows of `scene`: its public fields (`fields`)
  ## and their values now (`values`), read before the switch, which on a
  ## host that holds one scene lets the scene go.
  let
    fields = newJArray()
    values = newJObject()
  if scene of InterpretedFrameScene:
    let all = InterpretedFrameScene(scene).publicStateFields
    for i in 0 ..< all.len:
      let field = all[i]
      let f = newJObject()
      f.put("name", field.name)
      f.put("label", field.label)
      f.put("type", field.fieldType)
      f.put("placeholder", field.placeholder)
      f.put("secret", field.secret)
      if field.options.len > 0:
        let options = newJArray()
        for j in 0 ..< field.options.len:
          let o = newJObject()
          o.put("value", field.options[j].value)
          o.put("label", field.options[j].label)
          options.elems.add o
        f.put("options", options)
      fields.elems.add f
      let value = scene.state{field.name}
      if not value.isNil:
        values.put(field.name, copy(value))
  state.put("fields", fields)
  state.put("values", values)

{.pop.}

proc layoutAround(current: FrameScene): JsonNode =
  ## The layout a built-in scene opened over `current` is drawn in: the one
  ## `current` wears (its own, or the frame's choice: `layoutFor`), made
  ## afresh around it with what it has open going along by name
  ## (`openedOver`), for a taskbar to keep showing. nil without one. Only its
  ## own comes with what the install set for it; a chosen one starts from what
  ## was set on the frame, as it does around the scene.
  if current of InterpretedFrameScene:
    let
      own = InterpretedFrameScene(current).layoutSceneId.string
      worn = layoutFor(own)
    if worn.len > 0:
      result = newJObject()
      result.put("sceneId", worn)
      let layoutState =
        if worn != own or InterpretedFrameScene(current).layoutState.isNil: newJObject()
        else: copy(InterpretedFrameScene(current).layoutState)
      layoutState.put("openedOver", current.shownName)
      result.put("state", layoutState)

proc backFrom(loop: EventLoop, current: FrameScene): string =
  ## Where a built-in scene goes back to: the scene it was opened from, else
  ## (one opened by name, or one that left the list) the list's first; "" for
  ## none. The frame's home (the switcher an ESP32 starts on with nothing
  ## picked, `state.home`; docs/scene-switcher.md "The frame's home") goes
  ## nowhere.
  if current.state{"home"}.getBool():
    return SceneSwitcherId
  result = current.state{"from"}.getStr()
  # A frame whose keys move nothing (one key, docs/buttons.md): its list walks
  # on a press, and the hold that opened it opens the scene it highlights.
  if current.id.string == SceneSwitcherId and frameHasNoArrows(loop.frameConfig):
    let lit = current.state{"highlight"}.getStr()
    if lit.len > 0 and SceneId(lit) in loop.sceneOrderOf():
      result = lit
  when not defined(frameosEmbedded):
    # The settings opened from the setup hotspot's screen ("Set up Wi-Fi
    # here"): Back is a scene of the frame's, not the screen that asks for a
    # phone again. The hotspot itself goes when a join works or its time is up.
    if result == "system/wifiHotspot":
      result = if loop.sceneOrderOf().len > 0: "" else: "system/index"
  if result.len == 0:
    let order = loop.sceneOrderOf()
    if order.len > 0:
      result = order[0].string

proc builtInScene(loop: EventLoop, envelope: EventEnvelope, sceneId: string): bool =
  ## `sceneSwitcher` and `sceneSettings`: the built-in scene, told which scene
  ## it was opened from. While one shows, its own command goes back to that
  ## scene (the settings unsaved): the swipe that opened it closes it. The
  ## settings opened from the list (`list`) go back to the list, and the list
  ## asked for over the settings is the list, not a way back. The list asked
  ## to stay (`stay`, a Home key) stays, which `process` answers. The switcher
  ## forgets a scene that left the list, and one opened by name knows none:
  ## then the list's first. The settings get the scene's fields.
  # One way out (no early `return`): on the ESP32 every one repeats the
  # clean-up of what was made so far, in flash.
  let current = loop.shown
  let payload = newJObject()
  let page = envelope.payload{"page"}.getStr()
  let sceneId = if page != "safe" and current.isBuiltIn and current.id.string == sceneId and
      current.state{"list"}.getBool(): SceneSwitcherId else: sceneId
  var next = sceneId
  # The other built-in scene asked for over one, where it says so: it opens in
  # its place, the scene behind staying behind and the layout going on as it
  # was. From the settings to the scene list; from the scene list straight to the
  # frame page (its gear, the way back from a layout that broke the scenes).
  let swap = current.isBuiltIn and (if sceneId == SceneSwitcherId:
      isSceneSettings(current.id.string)
    else: current.id.string == SceneSwitcherId and page in ["frame", "layout", "scene"])
  # `{page: "safe"}` (safe mode): the frame page with no layout around it,
  # opened or not already. The scene it came from, and its layout, stay as they
  # are, so closing it unsaved changes nothing.
  let safe = page == "safe"
  if swap:
    let state = newJObject()
    state.put("from", current.state{"from"}.getStr())
    if current.state{"home"}.getBool():
      state.put("home", true)
    let worn = current.state{"layout"}
    if not worn.isNil:
      state.put("layout", copy(worn))
    if sceneId == SceneSettingsId:
      state.put("list", true)
      # The settings of the scene the list was opened from (its gear's page,
      # and the frame page's "Current scene" row): read when the list opened,
      # as the scene may be gone since.
      for key in ["fields", "values"]:
        let kept = current.state{key}
        if not kept.isNil:
          state.put(key, copy(kept))
      if page in ["frame", "layout"]:
        state.put("opened", page)
    payload.put("state", state)
  elif not current.isBuiltIn or safe:
    let state = newJObject()
    state.put("from", if current.isNil: "" elif current.isBuiltIn: current.state{"from"}.getStr() else: current.id.string)
    # It is drawn in the layout of the scene it was opened from.
    if safe:
      state.put("noLayout", true)
    else:
      let worn = layoutAround(current)
      if not worn.isNil:
        state.put("layout", worn)
    if sceneId == SceneSettingsId or (sceneId == SceneSwitcherId and not current.isBuiltIn and not safe):
      # The list keeps them too: its gear opens these settings (docs/buttons.md).
      if not current.isBuiltIn:
        current.settingsOf(state)
    if sceneId == SceneSettingsId:
      # `{page: "frame"}`: straight to the frame's own page, if it has one, and
      # `{page: "layout"}` to the layout's settings on it.
      if safe or page in ["frame", "layout"]:
        state.put("opened", if safe: "frame" else: page)
    payload.put("state", state)
  else:
    next = loop.backFrom(current)
    if next != current.id.string:
      sceneWentBackTo = next
      # Gone back, done: not left open in a window (`builtInsAway`).
      current.state.put("goneBack", true)
  if safe and not current.isNil and current.id.string == sceneId:
    # Already up (the pull before this one opened it): no switch to make.
    loop.runOnScene(current, evSetCurrentScene, payload, eventPolicy(evSetCurrentScene), envelope.fromRender,
      eoSystem)
    result = true
  elif next.len == 0 and current.isBuiltIn:
    # Nothing to go back to (an ESP32 given no scene yet, which opened the
    # settings from its status screen): the host lets the built-in scene go.
    payload.put("sceneId", "")
    result = loop.host.selectScene(payload)
  elif next.len == 0:
    result = loop.refused(envelope, "noSceneOrder")
  elif not current.isNil and next == current.id.string:
    # The frame's home asked to go back: there is nowhere else, it stays.
    result = true
  else:
    payload.put("sceneId", next)
    result = loop.host.selectScene(payload)

proc settingsWindows(loop: EventLoop, envelope: EventEnvelope): bool =
  ## `sceneSettings` where built-in scenes stay open as windows (a desktop;
  ## docs/scene-settings.md "In a window"): every scene's settings are an
  ## instance of their own (`settingsWindowId`), opened from that scene with
  ## its fields and values, so several stay open side by side, each with its
  ## edits. The frame page (`{page: "frame"}`) is one window, the plain id,
  ## opened over the scene in front or over the scene the settings in front
  ## are for. While a scene's settings or the frame page are in front, the
  ## command goes back from them, as `builtInScene` does, but for the frame
  ## page asked for over a scene's settings, and the scene's settings
  ## (`{page: "scene"}`, its "Current scene" row) over the frame page; over the
  ## scene list it opens the settings of the scene the list was opened from,
  ## each in its window.
  let
    current = loop.shown
    page = envelope.payload{"page"}.getStr()
    framePage = page in ["frame", "layout"]
    payload = newJObject()
  # A scene's settings window asked for again, or the frame page: back. The
  # scene list instead opens the settings asked for over the scene it was
  # opened from (a swipe down over it), as the frame page opens over either.
  if current.isBuiltIn and isSceneSettings(current.id.string) and
      not (framePage and current.id.string != SceneSettingsId) and
      not (page == "scene" and current.id.string == SceneSettingsId):
    current.state.put("goneBack", true)
    if current.state{"list"}.getBool():
      return loop.builtInScene(envelope, SceneSwitcherId)
    sceneWentBackTo = loop.backFrom(current)
    payload.put("sceneId", sceneWentBackTo)
    return loop.host.selectScene(payload)
  let state = newJObject()
  let opener =
    if current.isNil: ""
    elif current.isBuiltIn: current.state{"from"}.getStr()
    else: current.id.string
  state.put("from", opener)
  if current.isBuiltIn:
    # Opened from the list with no desktop around it (a Raspberry Pi keeps
    # built-in scenes as windows whatever it wears): back is the list.
    if (current.id.string == SceneSwitcherId or current.state{"list"}.getBool()) and
        not isDesktopOpen(current.wornLayout):
      state.put("list", true)
    # The settings of a scene in front: the frame page wears their layout.
    let worn = current.state{"layout"}
    if not worn.isNil:
      state.put("layout", copy(worn))
  else:
    let worn = layoutAround(current)
    if not worn.isNil:
      state.put("layout", worn)
  if not current.isNil and not current.isBuiltIn:
    current.settingsOf(state)
  elif not framePage and opener.len > 0:
    # Over the scene list: the scene it was opened from, in its window.
    let scene = loop.host.sceneFor(some(SceneId(opener)))
    if not scene.isNil:
      scene.settingsOf(state)
  if framePage:
    state.put("opened", page)
  payload.put("state", state)
  # No scene to be the settings of: the one window, on its frame page.
  payload.put("sceneId", if framePage or opener.len == 0: SceneSettingsId
    else: settingsWindowId(opener))
  loop.host.selectScene(payload)

proc listens(loop: EventLoop, scene: FrameScene, name: string): bool =
  loop.host.sceneListens.isNil or loop.host.sceneListens(scene, name)

proc aliasPayload(alias: string, payload: JsonNode): JsonNode =
  ## The alias's own, smaller payload: the keys its contract row lists.
  result = newJObject()
  for index in 0 ..< aliasPayloadKeyCount(alias):
    let key = aliasPayloadKey(alias, index)
    let value = payload{key}
    if not value.isNil:
      result.put(key, value)

proc setDisplay(loop: EventLoop, on: bool, origin: EventOrigin, payload: JsonNode, target: Option[SceneId],
                fromRender: bool) =
  ## `turnOn`, `turnOff` and `toggleScreen`: the host switches the panel, and
  ## the scene hears what it became (a toggle is a `turnOn` or a `turnOff` to
  ## it, so a scene that pauses on `turnOff` needs to know nothing more).
  loop.c.display_on = on
  # On or off, the glass is not the dimmed one any more: the host says so
  # again when it dims (`dimmed=`).
  loop.c.dimmed = false
  loop.host.displayPower(on)
  let id = if on: eiTurnOn else: eiTurnOff
  discard loop.deliver(newEnvelope(id, if on: evTurnOn else: evTurnOff, payload, origin, target, fromRender),
    eventPolicy(id))

proc wake(loop: EventLoop, target: Option[SceneId]): bool =
  ## A key, an edge swipe or a touch on a dark screen: the screen turns on,
  ## and the scene hears `turnOn` from the frame itself. On a dimmed one the
  ## host has lit the glass already (it does at any input at the frame), and
  ## nothing else happens: false.
  if loop.c.display_on:
    return false
  loop.setDisplay(true, eoSystem, newJObject(), target, false)
  true

proc notePull(loop: EventLoop, delivery: InputDelivery): bool =
  ## Safe mode (docs/scene-layouts.md): true when this pull is the last of
  ## them, and is the way in and nothing else. Counted before any event map, so
  ## a frame whose map or layout is the problem still hears it (the count is
  ## fos_dispatch_pull's). Nothing is changed here: the panel it opens has no
  ## layout around it until it closes.
  if delivery.id != eiEdgeSwipe or delivery.payload.isNil:
    return false
  if fos_dispatch_pull(addr loop.c, delivery.payload{"edge"}.getStr() == "top", getMonoTime().ticks):
    loop.log(entryOf("layout:safeMode"))
    let open = newJObject()
    open.put("page", "safe")
    loop.enqueue(eoSystem, evSceneSettings, open)
    result = true

proc deliverInput(loop: EventLoop, target: Option[SceneId], delivery: InputDelivery, fromRender: bool): bool =
  ## An input event to the scene: under its name, and under each old name it
  ## has (`mouseMove` for `pointerMove`), each only when the scene listens.
  # Logged before the scene is asked for, like every other event: a press
  # nobody could hear is still a press somebody made.
  let policy = eventPolicy(delivery.id)
  if policy.log != elNone:
    loop.logEvent(delivery.name, delivery.origin, delivery.payload, target = target)
  if loop.notePull(delivery):
    return true
  var payload = delivery.payload
  # The frame's event map first, scene or no scene: a long press of LEFT is
  # the previous scene, and the scene never hears that press.
  if not loop.frameMapped(delivery.origin, delivery.name, payload):
    return true
  let scene = loop.host.sceneFor(target)
  if scene.isNil:
    return delivery.id == eiTap and not loop.host.tapNoScene.isNil and
      loop.host.tapNoScene(payload{"x"}.getInt(), payload{"y"}.getInt())
  # Then the installed scene's: a frame's REFRESH long press is the scene's
  # B, whoever listens.
  if not loop.sceneMapped(delivery.origin, scene, delivery.name, payload):
    return true
  if loop.listens(scene, delivery.name):
    loop.runOnScene(scene, delivery.name, payload, policy, fromRender, delivery.origin)
    result = true
  elif delivery.id == eiButton and payload{"action"}.getStr() == "press":
    # A scene with nothing to press and no ear for buttons (a photo frame):
    # its next and prev keys are its `forward` and `back`, as the edge
    # swipes are (docs/buttons.md), so a scene written for swipes works
    # with keys as it is. One with a UI moves its focus with them instead.
    let role = payload{"role"}.getStr()
    if role in ["next", "prev", "down", "up"]:
      # `result =`, not `return`: no alias follows a button, and an early
      # return is every live local's cleanup written out once more.
      let forward = role in ["next", "down"]
      let id = if forward: eiForward else: eiBack
      result = loop.deliver(newEnvelope(id, if forward: evForward else: evBack, newJObject(), eoSystem, target,
        fromRender), eventPolicy(id))
  # The old names are pointer events' (docs/events-contract.json `aliasOf`),
  # on every host: store scenes are immutable, and a touch scene written for
  # `mouseMove` runs on an ESP32's glass too.
  for index in 0 ..< eventAliasCount(delivery.name):
    let alias = eventAlias(delivery.name, index)
    if loop.listens(scene, alias):
      loop.runOnScene(scene, alias, aliasPayload(alias, payload), eventPolicy(alias), fromRender, delivery.origin)
      result = true

proc lockIcons*(loop: EventLoop): LockIcons = LockIcons(loop.c.lock_icons)
  ## When the marks show: the `screenLock` payload's `icons`.

proc lockHintLeft*(loop: EventLoop, now = getMonoTime()): int64 =
  ## How long the marks a key or a touch brought still show (`icons:
  ## "touch"`), in monotonic ticks: when the lock's picture is to be drawn
  ## again, without them. 0 or less when none are up.
  fos_dispatch_hint_left(addr loop.c, now.ticks)

proc lockMarksShown*(loop: EventLoop, now = getMonoTime()): bool =
  ## Whether a locked screen's picture carries its marks now (screen_lock.nim).
  fos_dispatch_marks_shown(addr loop.c, now.ticks)

proc takeLockMarks*(loop: EventLoop, now = getMonoTime()): bool =
  ## A locked pass has its picture: whether the marks go on it. The ones a
  ## key or a touch asked for count their time from here, not from the key:
  ## the pass that brings them may have had the whole picture to draw first
  ## (a frame woken from its sleep, 11 s of a photo on a 13.3" panel), and
  ## marks whose time ran out before they were drawn were never seen.
  fos_dispatch_take_marks(addr loop.c, now.ticks)

proc setLock(loop: EventLoop, locked: bool, payload: JsonNode, rule: int) =
  ## Locked as the `screenLock` payload says, by `rule` of the frame's map
  ## (-1: by none), or unlocked: what the hosts read.
  let look = if locked: payload else: nil
  inc loop.lockSerial
  loop.lockRule = if locked: rule else: -1
  loop.lockKeys = look{"keys"}
  loop.lockScene = look{"scene"}.getStr()
  # The marks are drawn where the keys are: a lock that does not say has none
  # to show, whatever its `icons`, and nothing at the frame wakes it for them.
  fos_dispatch_lock(addr loop.c, locked,
    if loop.lockKeys.isNil: ord(liNever).cint else: max(LockIconNames.find(look{"icons"}.getStr()), 0).cint)
  if not loop.host.screenLocked.isNil:
    loop.host.screenLocked(locked)

proc frameRule(loop: EventLoop, index: int): JsonNode =
  ## Rule `index` of the frame's event map, nil where it has none.
  if index >= 0 and not loop.frameConfig.isNil:
    let rules = loop.frameConfig.eventMap
    if not rules.isNil and rules.kind == JArray and index < rules.elems.len:
      result = rules.elems[index]

proc restoreLock*(loop: EventLoop, rule: int, touched = false) =
  ## Locked still, after a sleep that ended the runtime, as `lockRule` said
  ## before it (-1: as a `screenLock` without a payload locks): nothing is
  ## asked to be drawn for it (the glass kept the lock's picture).
  ## `touched`: a touch at the glass ended the sleep, which no host delivers
  ## as input (the finger is gone before the runtime is up); where the marks
  ## come at a touch, they come for it, as for the key a wake replays.
  var payload: JsonNode
  if rule >= 0:
    # The rule it was locked by is not in the map this runtime was given (the
    # map changed, or was not kept): nothing at the frame would unlock it, so
    # it wakes unlocked.
    let by = loop.frameRule(rule)
    if by.eventMapRuleEmits() != evScreenLock:
      return
    payload = by{"as"}
  loop.setLock(true, payload, rule)
  loop.c.lock_stale = false
  if touched and loop.lockIcons == liTouch:
    fos_dispatch_hint(addr loop.c, getMonoTime().ticks)
    loop.c.hint_wanted = false
    loop.host.requestRender()

proc takeLockStale*(loop: EventLoop): bool =
  ## Whether something asked for a picture since the lock's was drawn (the
  ## lock itself, a `render` from outside, a scene switched to): the pass
  ## draws it again. One that only puts the marks on or takes them off, or
  ## that the frame's own clock brought, finds it as it was.
  result = loop.c.lock_stale
  loop.c.lock_stale = false

proc lockWakes*(loop: EventLoop): string =
  ## The keys a locked frame was locked with, as the rule that locked it
  ## names them by their labels ("DOWN+UP"): all a host needs to wake for
  ## while it sleeps locked, and they unlock it. "" when anything at the
  ## frame may wake it: the marks come on a touch, or what locked it is no
  ## key the frame's map names by its label (a role, a swipe, a motion, the
  ## API, a scene's map).
  if loop.lockIcons != liTouch:
    let by = loop.frameRule(loop.lockRule)
    if by{"event"}.getStr() == evButton:
      result = by{"match", "label"}.getStr()

proc unlocks(loop: EventLoop, delivery: InputDelivery): bool =
  ## Whether an input event is one the frame's map makes `screenLock` (two
  ## keys held, or a motion a map binds): the only thing a locked screen lets
  ## through. Only the frame's map: a scene's may lock, never unlock.
  if loop.frameConfig.isNil:
    return false
  var index = 0
  let rule = matchingEventMapRule(loop.frameConfig.eventMap, delivery.name, delivery.payload, index)
  not rule.isNil and rule.eventMapRuleEmits() == evScreenLock

# What the gate asks of the event before it (dispatch/fos_dispatch_host.h).
{.push boundChecks: off.}

proc fos_dispatch_text(call: ptr GateCall, field: cint): cstring {.exportc, cdecl.} =
  let node = call.delivery.payload{GateFields[field]}
  if node.isNil or node.kind != JString: nil else: node.str.cstring

proc fos_dispatch_number(call: ptr GateCall, field: cint): int {.exportc, cdecl.} =
  number(call.delivery.payload{GateFields[field]}, -1)

{.pop.}

proc fos_dispatch_unlocks(call: ptr GateCall): bool {.exportc, cdecl.} =
  call.loop.unlocks(call.delivery[])

proc processInput(loop: EventLoop, envelope: EventEnvelope): bool =
  ## What a person did, through the input state: the position every pointer
  ## event carries, the key a code means, the gestures, the button's role and
  ## action. A `preprocessed` envelope (a tick's `longPress`) is already that.
  ## Then the gate (fos_dispatch_gate): on a dark screen a key, an edge swipe
  ## or a touch turns it on and goes nowhere else, nor does the rest of that
  ## press; a locked screen lets through only what unlocks it.
  var deliveries: seq[InputDelivery]
  if envelope.preprocessed:
    deliveries.add(InputDelivery(id: envelope.id, name: envelope.name, payload: envelope.payload,
      origin: envelope.origin))
  elif envelope.hasInput:
    loop.inputState.applyInput(envelope.input, envelope.origin, envelope.tMono, deliveries)
  elif not loop.inputState.applyNamedInput(envelope.name, envelope.payload, envelope.origin,
      envelope.tMono, deliveries):
    return loop.deliver(envelope, eventPolicy(envelope.id))
  var call = GateCall(loop: loop)
  fos_dispatch_gate_begin(addr loop.c)
  for i in 0 ..< deliveries.len:
    let delivery = addr deliveries[i]
    call.delivery = delivery
    # Made at the frame (its driver, or the ESP32 console's `event gpio`
    # standing in for it, origin system), not sent to it over the API.
    let gate = fos_dispatch_gate(addr loop.c, addr call, ord(delivery.id).cint,
      delivery.origin in {eoDriver, eoSystem})
    if gate == gateWake:
      if loop.wake(envelope.target):
        result = true
      fos_dispatch_woke(addr loop.c)
    elif gate == gateHint:
      fos_dispatch_hint(addr loop.c, getMonoTime().ticks)
    elif gate != gateSkip and loop.deliverInput(envelope.target, delivery[], envelope.fromRender):
      result = true
  fos_dispatch_gate_end(addr loop.c)

var commandOrigin* {.threadvar.}: EventOrigin
  ## Who sent the device command a host's `runtimeCommand` is running: what
  ## a frame's own log line says of a change it made (`sound:volume`).

proc process(loop: EventLoop, envelope: EventEnvelope): bool =
  ## False when the event came to nothing: refused, or no scene to take it.
  let policy = eventPolicy(envelope.id)
  # A custom event's allow-list depends on the scene it reaches; `deliver` asks.
  if policy.class != ecCustom and envelope.origin notin policy.origins:
    return loop.refused(envelope, "origin")
  if policy.class == ecInput:
    # Logged per delivered event, in deliverInput: a key is one line by name,
    # a motion report none.
    return loop.processInput(envelope)
  if policy.log != elNone:
    loop.logEvent(envelope.name, envelope.origin, envelope.payload, target = envelope.target)

  if policy.class == ecDeviceCommand:
    commandOrigin = envelope.origin
    loop.host.runtimeCommand(runtimeCommandOf(envelope.name).get(), envelope.payload)
    return true
  case envelope.id
  of eiRender:
    # A request, not a delivery: the scene hears "render" from the render pass.
    # Somebody outside the scene asking (the API, the cloud, a schedule, a
    # button, the preview) gets every embedded scene drawn anew, due or not;
    # the scene's own requests do not (scene_rhythm.nim).
    if envelope.origin notin {eoScene, eoSystem}:
      rhythmRequestFreshPass()
    elif envelope.origin == eoSystem:
      # The runtime has news for what shows (a link's code, a store's answer):
      # that scene runs, in a layout as without one, and none beside it.
      rhythmMarkDue(loop.host.sceneFor(none(SceneId)))
    if not loop.asleepTo(envelope.origin):
      loop.c.render_wanted = true
    result = true
  of eiSetCurrentScene:
    sceneWentBackTo = ""
    result = loop.selectScene(envelope)
    if result:
      loop.c.render_wanted = true
  of eiSceneSwitcher, eiSceneSettings:
    # Opening one is a choice; going back from one says so (`sceneWentBackTo`).
    sceneWentBackTo = ""
    if envelope.id == eiSceneSwitcher and envelope.origin != eoScene:
      # A layout with a home of its own over the list (`standsIn`) hears it
      # first, as a `back` that says `home`: from a page of its own that is the
      # way to its first one. What it does not take, the list does: it asks for
      # `sceneSwitcher` itself then, from the scene (so not here again).
      let showing = loop.shown
      if not showing.isNil and showing.id.string == SceneSwitcherId and
          not showing.wornLayout.isNil and showing.wornLayout.standsIn:
        let heard = newEnvelope(eiBack, evBack, newJObject(), eoEventMap, envelope.target, envelope.fromRender)
        heard.payload.put("home", true)
        if envelope.payload{"stay"}.getBool():
          heard.payload.put("stay", true)
        return loop.deliver(heard, eventPolicy(heard.id))
    if envelope.id == eiSceneSwitcher and envelope.payload{"stay"}.getBool():
      # The list is showing: pressed again (a Home pad touched twice), a Home
      # key does nothing, not even draw it again.
      let showing = loop.shown
      if not showing.isNil and showing.id.string == SceneSwitcherId:
        return true
      # "Go home" said over a scene (`home`): its layout hears so before the
      # switch, and one with a home of its own comes up on its first page, not
      # on the one the scene was picked from.
      if envelope.payload{"home"}.getBool() and not showing.isNil and not showing.wornLayout.isNil and
          loop.listens(showing.wornLayout, evBack):
        loop.host.runScene(showing.wornLayout, evBack, envelope.payload)
    # Where built-in scenes stay open as windows: one a scene, and the frame
    # page one of its own (`settingsWindows`). Safe mode's page as anywhere.
    if envelope.id == eiSceneSettings and builtInScenesStay and envelope.payload{"page"}.getStr() != "safe":
      result = loop.settingsWindows(envelope)
      if result:
        loop.c.render_wanted = true
      return
    result = loop.builtInScene(envelope,
      if envelope.id == eiSceneSwitcher: SceneSwitcherId else: SceneSettingsId)
    if result:
      loop.c.render_wanted = true
  of eiTurnOn, eiTurnOff, eiToggleScreen:
    loop.setDisplay(if envelope.id == eiToggleScreen: not loop.c.display_on else: envelope.id == eiTurnOn,
      envelope.origin, envelope.payload, envelope.target, envelope.fromRender)
    result = true
  of eiScreenLock:
    loop.setLock(not loop.c.locked, envelope.payload,
      if envelope.origin == eoEventMap: loop.lockRuleSeen else: -1)
    # Every panel draws again: the lock's picture, or the scene's own back.
    rhythmRequestFreshPass()
    loop.c.render_wanted = true
    result = true
  else:
    result = loop.deliver(envelope, policy)

proc drain*(loop: EventLoop, budget = DefaultDrainBudget): int =
  ## Delivers what is queued, oldest first, the main lane ahead of input, until
  ## the queue is empty or `budget` events ran; returns how many did. What a
  ## handler dispatches meanwhile is queued behind and delivered by this same
  ## call. Then the render rule: one `requestRender` if anything asked for it.
  ## A `drain` from inside a handler is a no-op — the outer one is already
  ## going to get there.
  if loop.c.draining:
    return 0
  loop.c.draining = true
  try:
    if loop.c.lost[]:
      # The lane dropped pointer input: whatever is down lets go, ahead of
      # everything else, so a drag does not resume from a position it never had.
      var cancels: seq[InputDelivery]
      loop.inputState.cancelPointers(eoDriver, cancels)
      for cancel in cancels:
        discard loop.deliverInput(none(SceneId), cancel, false)
    while result < budget:
      # The lane's reference to it is this one from here on.
      let envelope = taken(fos_dispatch_next(addr loop.c))
      if envelope.isNil:
        break
      inc result
      var ok = false
      try:
        ok = loop.process(envelope)
      except Exception as e:
        loop.logError(envelope.nameOf, e)
      finally:
        fos_dispatch_done(addr loop.c, addr envelope.c, ok)
  finally:
    loop.c.draining = false
  if fos_dispatch_take_render(addr loop.c):
    loop.host.requestRender()

proc tick*(loop: EventLoop, now = getMonoTime()): int =
  ## Time passing for the input state: a held pointer or button becomes a
  ## `longPress` (once, while it is held), a short button press whose
  ## double-press window closed a `press`, an idle cursor hides. And for the
  ## showing scene's UI (ui/events.nim): a `uiTimer` when a key's light is to
  ## go out or a held key types again. What it makes is queued (input lane)
  ## for the drain that follows; returns how many. Not while input waits in
  ## the lane: a key's `up` queued there would come after a long press its
  ## hold never reached; the drain applies it, each edge at its own time, and
  ## the next tick goes on from there.
  var made: seq[InputDelivery]
  if loop.c.lane[1].count == 0:
    loop.inputState.tick(now, made)
  if uiTimersPending():
    let current = loop.shown
    if not current.isNil and uiTimerDue(current.id.string, now) and
        not fos_dispatch_waits(addr loop.c, ord(eiUiTimer).cint):
      made.add(InputDelivery(id: eiUiTimer, name: evUiTimer, payload: newJObject(), origin: eoSystem))
  for i in 0 ..< made.len:
    let delivery = addr made[i]
    let envelope = newEnvelope(delivery.id, delivery.name, delivery.payload, delivery.origin, none(SceneId))
    envelope.tMono = now
    envelope.c.pointer_id = number(delivery.payload{"pointerId"}, 0)
    # The input state made it out of time passing, whatever run it passed in.
    envelope.c.flags = flagPreprocessed
    if loop.put(envelope, true, false):
      inc result

proc resetAfterAbort*(loop: EventLoop) =
  ## After an out-of-memory abort (single_scene_host.recoverAbortedRun): the
  ## longjmp skipped the `finally`s above. Left set, `draining` turned every
  ## later drain into a no-op, so no event reached a scene again, and the
  ## count of host runs marked everything dispatched from then on as coming
  ## from a render. The queue itself is intact; what is still in it is
  ## delivered.
  fos_dispatch_reset(addr loop.c)
  # A run on the access key's event that never came back: the frame page's
  # hooks, which `runOnScene` holds for such a run.
  offerFramePage()

# The render rule's one exception. `if-state-changed` exists so that what a
# person, a schedule or a control plane did shows up without the scene having
# to ask. A render that dispatches `setSceneState` to turn its own page is the
# scene talking to itself: were that to count, every render would cause the
# next one, forever. So an event is marked when it was dispatched from inside
# the host's render or lifecycle run (`hostRun`), or by a handler of an event
# so marked (fos_dispatch_stamp), and a marked event renders only by
# dispatching `render`.

template hostRun*(loop: EventLoop, body: untyped) =
  ## Around the host's own runs of a scene — its render, its init — so that
  ## what they dispatch is known to come from there.
  loop.c.host_runs = loop.c.host_runs +% 1
  try:
    body
  finally:
    loop.c.host_runs = loop.c.host_runs -% 1

proc dispatchNow*(loop: EventLoop, origin: EventOrigin, name: string, payload: JsonNode,
                  budget = DefaultDrainBudget): bool =
  ## `enqueue` and `drain`, for a host with one task and a caller waiting on an
  ## answer (an HTTP request, a console command). False when the event came to
  ## nothing — refused, no such scene; true when it ran, or is still queued
  ## behind a run in progress.
  let droppedBefore = fos_dispatch_watch(addr loop.c)
  loop.enqueue(origin, name, payload)
  discard loop.drain(budget)
  fos_dispatch_watched(addr loop.c, droppedBefore)

proc dispatchInputNow*(loop: EventLoop, origin: EventOrigin, event: sink InputEvent,
                       budget = DefaultDrainBudget): bool =
  ## `dispatchNow` for an input event a device made (input_event.nim).
  let droppedBefore = fos_dispatch_watch(addr loop.c)
  loop.enqueueInput(origin, event)
  discard loop.drain(budget)
  fos_dispatch_watched(addr loop.c, droppedBefore)

proc deliverLifecycle*(loop: EventLoop, scene: FrameScene, event: string, payload: JsonNode) =
  ## `open` and `close`: said by the host at the moment they are true, so they
  ## are not queued — a `close` has to reach the scene before it is gone. What
  ## their listeners dispatch is queued like anything else, and `open` renders
  ## by the same rule as any event (the host is about to render anyway).
  if scene.isNil:
    return
  if eventIsLogged(event):
    loop.logEvent(event, eoSystem, payload, scene)
  loop.hostRun:
    try:
      loop.host.runScene(scene, event, payload)
    except Exception as e:
      loop.logError(event, e)
