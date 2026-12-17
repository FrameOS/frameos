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
## What a host supplies is `EventHost` and nothing else. A loop belongs to one
## thread — the runner's on Linux, the only one there is elsewhere. On Linux
## other threads reach it through `channels.eventChannel`, which the runner
## empties into `enqueue`.

import std/[deques, hashes, json, monotimes, options, sequtils, strutils, tables]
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

const
  LockHintMs* = 4000
    ## How long a locked screen's marks stay after a key or a touch brought
    ## them (`icons: "touch"`).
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

  EventEnvelope* = object
    id*: EventId      ## the event's place in the contract, `eiCustom` for a scene's own
    name*: string     ## its name, for a log line and a custom event
    payload*: JsonNode
    target*: Option[SceneId]
    origin*: EventOrigin
    seq*: uint64      ## order of arrival at this loop
    tMono*: MonoTime  ## when it arrived
    fromRender*: bool ## dispatched by a render (or an `init` / `open` / `close`), or by a handler of such an event
    preprocessed*: bool ## already through input_state (a tick's longPress): deliver as it is
    # What a device of the frame made, as values (input_event.nim): a Linux
    # driver's struct, the ESP32's touch, keys and Bluetooth.
    # No JSON until a listener wants it (input_state.applyInput). A lane holds
    # what is queued, not its capacity: a drag coalesces into one slot.
    hasInput*: bool   ## `input` is the message and `payload` nil
    input*: InputEvent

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

  EventLoop* = ref object of RootObj
    host*: EventHost
    frameConfig*: FrameConfig
    laneCapacity*: int
    # Two lanes. Input — what a person did, arriving in bursts from a driver —
    # waits behind everything else, so a reboot or a scene switch is never stuck
    # behind a drag. Within a lane, order of arrival.
    main: Deque[EventEnvelope]
    input: Deque[EventEnvelope]
    nextSeq: uint64
    # Pulls down from the top edge in a row: the way out of a bad layout.
    pulls: int
    lastPull: int64 ## monotonic ticks, nanoseconds
    draining: bool
    renderWanted: bool
    # The render rule's one exception. `if-state-changed` exists so that what a
    # person, a schedule or a control plane did shows up without the scene
    # having to ask. A render that dispatches `setSceneState` to turn its own
    # page is the scene talking to itself: were that to count, every render
    # would cause the next one, forever. So an event is marked when it was
    # dispatched from inside the host's render or lifecycle run (`hostRun`), or
    # by a handler of an event so marked, and a marked event renders only by
    # dispatching `render`.
    hostRunDepth: int
    handlingFromRender: bool
    # `dispatchNow`: the envelope whose fate its caller wants to hear.
    watchSeq: uint64
    watching, watchedOk: bool
    dropped*: int ## events refused because a lane was full; the host reports and resets it
    inputState*: InputState
    # Display power, as far as the dispatcher asked for it: `toggleScreen`
    # flips it, and a touch on a dark screen turns it back on and is the
    # screen's, never the scene's, until it lifts (`waking`, by pointer id).
    displayOn*: bool
    waking: seq[int]
    wakingKeys: seq[string]
      ## Keys that went down on a dark screen and turned it on: nothing of
      ## them (their up, their press or long press, a pair they make) reaches
      ## anyone until they come up.
    locked*: bool
      ## The screen lock (`screenLock`, docs/buttons.md "The screen lock"):
      ## what a person does at the frame reaches nothing but the rule that
      ## unlocks it, the scene asks for no picture, and the host draws the
      ## lock's own and sleeps under it (screen_lock.nim).
    lockKeys*: JsonNode ## where the keys that unlock it sit: the `screenLock` payload's `keys`
    lockScene*: string
      ## The lock screen: the scene whose picture a locked frame shows (the
      ## payload's `scene`). "": the scene it was locked on, faded.
    lockIcons*: LockIcons ## when the marks show: the payload's `icons`
    lockRule*: int
      ## Which rule of the frame's map it is locked by, -1 for none (the API,
      ## a scene's map) and while it is not locked: what a host whose sleep
      ## ends its runtime (an ESP32's deep sleep) hands back to `restoreLock`
      ## at the wake.
    lockRuleSeen: int ## the rule of the frame's map that last emitted `screenLock` (`mapped`)
    lockSerial*: int ## counts the locks and unlocks: a host's kept lock picture is one lock's
    lockStale: bool  ## a picture was asked for since the lock's was drawn (`takeLockStale`)
    hintWanted: bool ## a render for the lock's marks alone (`hintLock`)
    hintOwed: bool   ## those marks are not on the picture yet (`takeLockMarks`)
    lockHintUntil: int64
      ## Until when the marks a key or a touch brought show (monotonic ticks,
      ## 0 for none): `icons: "touch"`.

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
    let scene = if loop.host.sceneFor.isNil: nil else: loop.host.sceneFor(none(SceneId))
    return (not loop.frameConfig.isNil and namesPair(loop.frameConfig.eventMap)) or
      (not scene.isNil and namesPair(scene.eventMap))
  let voice = action == "longPress"
  let probe = %*{"pin": pin, "label": label, "role": role, "action": action}
  let scene = if voice or loop.host.sceneFor.isNil: nil else: loop.host.sceneFor(none(SceneId))
  (not loop.frameConfig.isNil and boundIn(loop.frameConfig.eventMap, probe, action, voice)) or
    (not scene.isNil and boundIn(scene.eventMap, probe, action, voice))

proc newEventLoop*(host: EventHost, frameConfig: FrameConfig,
                   laneCapacity = DefaultLaneCapacity): EventLoop =
  let loop = EventLoop(host: host, frameConfig: frameConfig, laneCapacity: laneCapacity,
    main: initDeque[EventEnvelope](), input: initDeque[EventEnvelope](),
    inputState: initInputState(frameConfig), displayOn: true, lockRule: -1, lockRuleSeen: -1)
  loop.inputState.keyboardAt = host.keyboardAt
  loop.inputState.bound = proc (pin: int, label, role, action: string): bool = loop.bound(pin, label, role, action)
  loop.inputState.cursorScale = proc (): float =
    # A mouse crosses a scaled UI as fast as an unscaled one: the showing
    # scene's scale, read at each relative move.
    let current = if loop.host.sceneFor.isNil: nil else: loop.host.sceneFor(none(SceneId))
    effectiveRenderScale(current, loop.frameConfig)
  loop

proc pending*(loop: EventLoop): int =
  loop.main.len + loop.input.len

when defined(testing):
  proc inputLaneForTest*(loop: EventLoop): seq[EventEnvelope] =
    for envelope in loop.input:
      result.add envelope

proc log(loop: EventLoop, entry: JsonNode) =
  if not loop.host.log.isNil:
    loop.host.log(entry)

# ------------------------------------------------------------------ enqueue

proc isStructInput(envelope: EventEnvelope): bool =
  envelope.hasInput

proc isPointerMoveEnvelope(envelope: EventEnvelope): bool =
  envelope.id == eiPointerMove or envelope.id == eiMouseMove

proc laneFull(loop: EventLoop, envelope: EventEnvelope, lane: var Deque[EventEnvelope], policy: EventPolicy) =
  ## A full lane drops the newest event and counts it — except the end of a
  ## pointer's life: a `pointerUp` or `pointerCancel` evicts the newest queued
  ## move to make room, and when there is none to evict, what is down gets a
  ## `pointerCancel` at the next drain, so a scene is never stuck "pressed".
  if envelope.id in {eiPointerUp, eiMouseUp, eiPointerCancel}:
    var evicted = false
    var kept: seq[EventEnvelope]
    while lane.len > 0:
      let last = lane.popLast()
      if last.isPointerMoveEnvelope:
        evicted = true
        break
      kept.add(last)
    for index in countdown(kept.len - 1, 0):
      lane.addLast(kept[index])
    if evicted:
      lane.addLast(envelope)
      inc loop.dropped
      return
    loop.inputState.pointerInputLost = true
  elif policy.device == edPointer:
    loop.inputState.pointerInputLost = true
  inc loop.dropped

proc carryPoints(older, newer: JsonNode) =
  ## A move that replaces a queued one (`coalesce: latest`) carries where that
  ## one was, and what it carried, in `points` before its own (docs/events.md
  ## "Pointer"), at most MovePointsMax of them.
  let (x, y) = (older{"x"}, older{"y"})
  if x.isNil or y.isNil or x.kind != JInt or y.kind != JInt:
    return
  var flat: seq[JsonNode]
  proc addPoints(payload: JsonNode) =
    let points = payload{"points"}
    if not points.isNil and points.kind == JArray:
      for i in 0 ..< points.len div 2:
        flat.add points[2 * i]
        flat.add points[2 * i + 1]
  addPoints(older)
  flat.add x
  flat.add y
  addPoints(newer)
  thinPoints(flat)
  newer["points"] = %flat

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
  let envelope = EventEnvelope(id: id, name: name,
    payload: (if payload.isNil or payload.kind != JObject: newJObject() else: payload),
    target: target, origin: origin, seq: loop.nextSeq, tMono: getMonoTime(),
    fromRender: loop.hostRunDepth > 0 or loop.handlingFromRender)
  inc loop.nextSeq
  let lane = if policy.class == ecInput: addr loop.input else: addr loop.main
  if policy.coalesceLatest and lane[].len > 0 and lane[].peekLast.id == id and
      (id != eiCustom or lane[].peekLast.name == name) and
      lane[].peekLast.target == target and lane[].peekLast.origin == origin and
      not lane[].peekLast.isStructInput and
      lane[].peekLast.payload{"pointerId"}.getInt(0) == envelope.payload{"pointerId"}.getInt(0):
    # The positions it replaces go on in `points`, oldest first: a drawing
    # scene keeps every point of a stroke that came while it was busy.
    carryPoints(lane[].peekLast.payload, envelope.payload)
    lane[].peekLast = envelope
    return
  if lane[].len >= loop.laneCapacity:
    loop.laneFull(envelope, lane[], policy)
    return
  lane[].addLast(envelope)

proc enqueueInput*(loop: EventLoop, origin: EventOrigin, event: sink InputEvent) =
  ## One input event a device made, as values: no JSON until a listener wants
  ## it. A motion report replaces the queued one for the same pointer, its
  ## position and the positions it carried going on in its `trail`, oldest
  ## first; a relative mouse's counts add up, so a drag the panel refresh held
  ## back lands where the hand is and not where it was a slot ago.
  let name =
    case event.id
    of eiPointerMove: evPointerMove
    of eiPointerDown: evPointerDown
    of eiPointerUp: evPointerUp
    of eiPointerCancel: evPointerCancel
    of eiWheel: evWheel
    of eiKeyDown: evKeyDown
    of eiKeyUp: evKeyUp
    of eiGpio: evGpio
    of eiButton: evButton
    else: return # no device makes it as values
  let isMove = event.id == eiPointerMove
  if isMove and loop.input.len > 0 and loop.input.peekLast.hasInput and loop.input.peekLast.origin == origin and
      loop.input.peekLast.input.id == eiPointerMove:
    let last = addr loop.input.peekLast
    if ifRelative in event.flags and ifRelative in last.input.flags:
      last.input.x += event.x
      last.input.y += event.y
      return
    if ifPosition in event.flags and ifPosition in last.input.flags and
        last.input.pointerId == event.pointerId:
      var trail = move(last.input.trail)
      trail.add last.input.x
      trail.add last.input.y
      trail.add event.trail
      thinPoints(trail)
      event.trail = move(trail)
      last.input = event
      last.seq = loop.nextSeq
      last.tMono = getMonoTime()
      inc loop.nextSeq
      return
  let envelope = EventEnvelope(id: event.id, name: name, hasInput: true, input: event, origin: origin,
    seq: loop.nextSeq, tMono: getMonoTime(), fromRender: loop.hostRunDepth > 0 or loop.handlingFromRender)
  inc loop.nextSeq
  if loop.input.len >= loop.laneCapacity:
    loop.laneFull(envelope, loop.input, eventPolicy(envelope.id))
    return
  loop.input.addLast(envelope)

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
  if origin == eoHttpWrite:
    # The access key speaks to scenes, never to the frame: for this run the
    # frame offers no page (frame_settings_hooks.nim), so neither the frame
    # page nor an app with `frameos.frame` restarts, updates or re-joins the
    # frame on what the key sent.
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
  of raAlways: loop.renderWanted = true
  of raIfStateChanged:
    if watchState and stateHash(scene) != before:
      loop.renderWanted = true
  of raNever: discard

proc mapped(loop: EventLoop, rules: JsonNode, scope: string, sceneId: string,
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
  var entry = %*{"event": "event:mapped", "name": name, "scope": scope, "rule": index, "as": write}
  if sceneId.len > 0:
    entry["sceneId"] = %sceneId
  let emit = rule.eventMapRuleEmits()
  if emit.len > 0:
    entry["emit"] = %emit
    loop.log(entry)
    if emit == evScreenLock:
      # The lock this makes is of this rule (`lockRule`); a scene's map is no
      # place a wake finds one.
      loop.lockRuleSeen = if sceneId.len == 0: index else: -1
    loop.enqueue(eoEventMap, emit, copy(write))
    return false
  loop.log(entry)
  payload = applyEventMapRule(rule, payload)
  true

proc frameMapped(loop: EventLoop, origin: EventOrigin, name: string, payload: var JsonNode): bool =
  ## The frame's event map, first and without a scene: a press bound here is
  ## the frame's whatever is showing. What the map itself emitted is exempt.
  if origin == eoEventMap or loop.frameConfig.isNil:
    return true
  loop.mapped(loop.frameConfig.eventMap, "frame", "", name, payload)

proc sceneMapped(loop: EventLoop, origin: EventOrigin, scene: FrameScene, name: string,
                 payload: var JsonNode): bool =
  ## The installed scene's event map, after the frame's.
  if origin == eoEventMap:
    return true
  loop.mapped(scene.eventMap, "scene", scene.id.string, name, payload)

proc refused(loop: EventLoop, envelope: EventEnvelope, reason: string, sceneId = ""): bool =
  ## Logs `event:refused` (docs/events.md) and is false, so a caller can
  ## `return loop.refused(...)`. One proc: every `%*` call site is its own
  ## copy of the object-building code.
  var entry = %*{"event": "event:refused", "name": envelope.name, "origin": $envelope.origin}
  if sceneId.len > 0:
    entry["sceneId"] = %sceneId
  entry["reason"] = %reason
  loop.log(entry)
  false

when defined(testing):
  proc backdatePullsForTest*(loop: EventLoop, ms: int) =
    ## As if the last pull were `ms` longer ago.
    loop.lastPull -= ms.int64 * 1_000_000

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

proc selectScene(loop: EventLoop, envelope: EventEnvelope): bool =
  ## `setCurrentScene`: by `sceneId`, or by `direction` through the host's
  ## scene order (`next` / `prev` of the scene showing, wrapping around; the
  ## list's first or last when nothing is). While the scene switcher shows, a
  ## direction is its `forward` / `back` instead (the highlight a screenful of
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
      let current = loop.host.sceneFor(none(SceneId))
      if not current.isNil and current.id.string == SceneSwitcherId:
        # Said with its direction: a plain `back` there is the way out.
        var heard = envelope
        heard.id = if direction == "next": eiForward else: eiBack
        heard.name = if direction == "next": evForward else: evBack
        heard.payload = newJObject()
        heard.payload["direction"] = newJString(direction)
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
      if direction == "next":
        index = if index < 0: 0 else: (index + 1) mod order.len
      else:
        index = if index < 0: order.len - 1 else: (index + order.len - 1) mod order.len
      payload = if payload.isNil or payload.kind != JObject: newJObject() else: copy(payload)
      payload["sceneId"] = %order[index].string
  loop.host.selectScene(payload)

{.push boundChecks: off, fieldChecks: off.}

proc put(node: JsonNode, key: string, value: JsonNode) =
  ## `node[key] = value` for an object node, without the assert json's
  ## inline `[]=` brings into every caller.
  node.fields[key] = value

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
      f.put("name", newJString(field.name))
      f.put("label", newJString(field.label))
      f.put("type", newJString(field.fieldType))
      f.put("placeholder", newJString(field.placeholder))
      f.put("secret", newJBool(field.secret))
      if field.options.len > 0:
        let options = newJArray()
        for j in 0 ..< field.options.len:
          let o = newJObject()
          o.put("value", newJString(field.options[j].value))
          o.put("label", newJString(field.options[j].label))
          options.elems.add o
        f.put("options", options)
      fields.elems.add f
      let value = scene.state{field.name}
      if not value.isNil:
        values.put(field.name, copy(value))
  state.put("fields", fields)
  state.put("values", values)
  # The services its apps use, for the frame page's Service keys
  # (docs/service-keys.md "Typing a key on the frame").
  if scene of InterpretedFrameScene and InterpretedFrameScene(scene).declaredServices.len > 0:
    state.put("services", %InterpretedFrameScene(scene).declaredServices)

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
      result.put("sceneId", newJString(worn))
      let layoutState =
        if worn != own or InterpretedFrameScene(current).layoutState.isNil: newJObject()
        else: copy(InterpretedFrameScene(current).layoutState)
      layoutState.put("openedOver", newJString(current.shownName))
      result.put("state", layoutState)

proc backFrom(loop: EventLoop, current: FrameScene): string =
  ## Where a built-in scene goes back to: the scene it was opened from, else
  ## (one opened by name, or one that left the list) the list's first; "" for
  ## none. The frame's home (the switcher an ESP32 starts on with nothing
  ## picked, `state.home`; docs/scene-switcher.md "The frame's home") and the
  ## settings opened over it go back to it.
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
  ## scene (the settings unsaved): the swipe that opened it closes it, and so
  ## does the other edge's, but for the other one asked for in its place
  ## (`swap`: the list with `{swap: true}` or on a desktop, the frame page
  ## over the switcher) and for the list asked to stay (`stay`, a Home key:
  ## the list from anywhere, and with it showing nothing at all, which
  ## `process` answers). The switcher forgets a scene that left the
  ## list, and one opened by name knows none: then the list's first. The
  ## settings get the scene's fields.
  # One way out (no early `return`): on the ESP32 every one repeats the
  # clean-up of what was made so far, in flash.
  let current = loop.host.sceneFor(none(SceneId))
  let payload = newJObject()
  var next = sceneId
  let page = envelope.payload{"page"}.getStr()
  # The other built-in scene asked for over one, where it says so: it opens in
  # its place, the scene behind staying behind and the layout going on as it
  # was. From a scene's settings straight to the scene list when asked (a
  # taskbar's Start, a Home key), alike on every host, and always on a desktop, where the
  # settings stay open in their window; from the scene list straight to the
  # frame page (its gear, the way back from a layout that broke the scenes).
  let swap = current.isBuiltIn and (if sceneId == SceneSwitcherId:
      isSceneSettings(current.id.string) and (envelope.payload{"swap"}.getBool() or
        envelope.payload{"stay"}.getBool() or builtInScenesStay)
    else: current.id.string == SceneSwitcherId and page in ["frame", "scene"])
  # `{page: "safe"}` (safe mode): the frame page with no layout around it,
  # opened or not already. The scene it came from, and its layout, stay as they
  # are, so closing it unsaved changes nothing.
  let safe = page == "safe"
  if swap:
    let state = newJObject()
    state.put("from", newJString(current.state{"from"}.getStr()))
    if current.state{"home"}.getBool():
      state.put("home", newJBool(true))
    let worn = current.state{"layout"}
    if not worn.isNil:
      state.put("layout", copy(worn))
    if sceneId == SceneSettingsId:
      # The settings of the scene the list was opened from (its gear's page,
      # and the frame page's "Current scene" row): read when the list opened,
      # as the scene may be gone since.
      for key in ["fields", "values"]:
        let kept = current.state{key}
        if not kept.isNil:
          state.put(key, copy(kept))
      if page == "frame":
        state.put("opened", newJString("frame"))
    payload.put("state", state)
  elif not current.isBuiltIn or safe:
    let state = newJObject()
    state.put("from", newJString(if current.isNil: "" elif current.isBuiltIn: current.state{"from"}.getStr() else: current.id.string))
    # It is drawn in the layout of the scene it was opened from.
    if safe:
      state.put("noLayout", newJBool(true))
    else:
      let worn = layoutAround(current)
      if not worn.isNil:
        state.put("layout", worn)
    if sceneId == SceneSettingsId or (sceneId == SceneSwitcherId and not current.isBuiltIn and not safe):
      # The list keeps them too: its gear opens these settings (docs/buttons.md).
      if not current.isBuiltIn:
        current.settingsOf(state)
    if sceneId == SceneSettingsId:
      # `{page: "frame"}`: straight to the frame's own page, if it has one.
      if safe or page == "frame":
        state.put("opened", newJString("frame"))
    payload.put("state", state)
  else:
    next = loop.backFrom(current)
    if next != current.id.string:
      sceneWentBackTo = next
      # Gone back, done: not left open in a window (`builtInsAway`).
      current.state.put("goneBack", newJBool(true))
  if safe and not current.isNil and current.id.string == sceneId:
    # Already up (the pull before this one opened it): no switch to make.
    loop.runOnScene(current, evSetCurrentScene, payload, eventPolicy(evSetCurrentScene), envelope.fromRender,
      eoSystem)
    result = true
  elif next.len == 0 and current.isBuiltIn:
    # Nothing to go back to (an ESP32 given no scene yet, which opened the
    # settings from its status screen): the host lets the built-in scene go.
    payload.put("sceneId", newJString(""))
    result = loop.host.selectScene(payload)
  elif next.len == 0:
    result = loop.refused(envelope, "noSceneOrder")
  elif not current.isNil and next == current.id.string:
    # The frame's home asked to go back: there is nowhere else, it stays.
    result = true
  else:
    payload.put("sceneId", newJString(next))
    if next == SceneSwitcherId and not current.isNil and current.state{"home"}.getBool():
      # Back from the settings opened over the frame's home: home again.
      let state = newJObject()
      state.put("home", newJBool(true))
      payload.put("state", state)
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
    current = loop.host.sceneFor(none(SceneId))
    page = envelope.payload{"page"}.getStr()
    framePage = page == "frame"
    payload = newJObject()
  # A scene's settings window asked for again, or the frame page: back. The
  # scene list instead opens the settings asked for over the scene it was
  # opened from (a swipe down over it), as the frame page opens over either.
  if current.isBuiltIn and isSceneSettings(current.id.string) and
      not (framePage and current.id.string != SceneSettingsId) and
      not (page == "scene" and current.id.string == SceneSettingsId):
    sceneWentBackTo = loop.backFrom(current)
    current.state.put("goneBack", newJBool(true))
    payload.put("sceneId", newJString(sceneWentBackTo))
    return loop.host.selectScene(payload)
  let state = newJObject()
  let opener =
    if current.isNil: ""
    elif current.isBuiltIn: current.state{"from"}.getStr()
    else: current.id.string
  state.put("from", newJString(opener))
  if current.isBuiltIn:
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
    state.put("opened", newJString("frame"))
  payload.put("state", state)
  # No scene to be the settings of: the one window, on its frame page.
  payload.put("sceneId", newJString(if framePage or opener.len == 0: SceneSettingsId
    else: settingsWindowId(opener)))
  loop.host.selectScene(payload)

proc listens(loop: EventLoop, scene: FrameScene, name: string): bool =
  loop.host.sceneListens.isNil or loop.host.sceneListens(scene, name)

proc aliasPayload(alias: string, payload: JsonNode): JsonNode =
  ## The alias's own, smaller payload: the keys its contract row lists.
  result = newJObject()
  for index in 0 ..< aliasPayloadKeyCount(alias):
    let key = aliasPayloadKey(alias, index)
    if payload.hasKey(key):
      result[key] = payload[key]

proc setDisplay(loop: EventLoop, on: bool, envelope: EventEnvelope): bool =
  ## `turnOn`, `turnOff` and `toggleScreen`: the host switches the panel, and
  ## the scene hears what it became (a toggle is a `turnOn` or a `turnOff` to
  ## it, so a scene that pauses on `turnOff` needs to know nothing more).
  loop.displayOn = on
  loop.host.displayPower(on)
  var heard = envelope
  heard.id = if on: eiTurnOn else: eiTurnOff
  heard.name = if on: evTurnOn else: evTurnOff
  discard loop.deliver(heard, eventPolicy(heard.id))
  true

proc wake(loop: EventLoop, target: Option[SceneId]) =
  ## A key, an edge swipe or a touch on a dark screen: the screen turns on,
  ## and the scene hears `turnOn` from the frame itself.
  discard loop.setDisplay(true, EventEnvelope(id: eiTurnOn, name: evTurnOn, payload: newJObject(), origin: eoSystem,
    target: target))

proc pointerIdOf(delivery: InputDelivery): int =
  ## The pointer a pointer event or a gesture is about, -1 for anything else.
  if delivery.payload.isNil or delivery.payload.kind != JObject or not delivery.payload.hasKey("pointerId"):
    return -1
  delivery.payload["pointerId"].getInt(-1)

proc notePull(loop: EventLoop, delivery: InputDelivery): bool =
  ## Safe mode (docs/scene-layouts.md): true when this pull is the last of
  ## them, and is the way in and nothing else. Counted before any event map, so
  ## a frame whose map or layout is the problem still hears it. Nothing is
  ## changed here: the panel it opens has no layout around it until it closes.
  if delivery.name != evEdgeSwipe or delivery.payload.isNil:
    return false
  if delivery.payload{"edge"}.getStr() != "top":
    # A swipe in from another edge is somebody finding their way round (the
    # settings opened, then closed from the bottom), not a frame they cannot
    # use: ten such openings in a minute were taking them to safe mode.
    loop.pulls = 0
    return false
  let now = getMonoTime().ticks
  # int64 before the multiply: 5 s in nanoseconds is past a 32-bit int (an
  # ESP32's, wasm32's), and the second pull from the top overflowed there.
  if loop.pulls > 0 and now - loop.lastPull > GestureSafeModeGapMs.int64 * 1_000_000:
    loop.pulls = 0
  loop.lastPull = now
  inc loop.pulls
  if loop.pulls >= GestureSafeModePulls:
    loop.pulls = 0
    loop.log(%*{"event": "layout:safeMode"})
    let open = newJObject()
    open.put("page", newJString("safe"))
    loop.enqueue(eoSystem, evSceneSettings, open)
    result = true

proc deliverInput(loop: EventLoop, target: Option[SceneId], delivery: InputDelivery, fromRender: bool): bool =
  ## An input event to the scene: under its name, and under each old name it
  ## has (`mouseMove` for `pointerMove`), each only when the scene listens.
  # Logged before the scene is asked for, like every other event: a press
  # nobody could hear is still a press somebody made.
  if eventIsLogged(delivery.name):
    loop.log(withEventPayload(%*{"event": "event:" & delivery.name, "origin": $delivery.origin},
      delivery.name, delivery.payload))
  if loop.notePull(delivery):
    return true
  var payload = delivery.payload
  # The frame's event map first, scene or no scene: a long press of LEFT is
  # the previous scene, and the scene never hears that press.
  if not loop.frameMapped(delivery.origin, delivery.name, payload):
    return true
  let scene = loop.host.sceneFor(target)
  if scene.isNil:
    return delivery.name == evTap and not loop.host.tapNoScene.isNil and
      loop.host.tapNoScene(payload{"x"}.getInt(), payload{"y"}.getInt())
  # Then the installed scene's: a frame's REFRESH long press is the scene's
  # B, whoever listens.
  if not loop.sceneMapped(delivery.origin, scene, delivery.name, payload):
    return true
  if loop.listens(scene, delivery.name):
    loop.runOnScene(scene, delivery.name, payload, eventPolicy(delivery.name), fromRender, delivery.origin)
    result = true
  elif delivery.name == evButton and payload{"action"}.getStr() == "press":
    # A scene with nothing to press and no ear for buttons (a photo frame):
    # its next and prev keys are its `forward` and `back`, as the edge
    # swipes are (docs/buttons.md), so a scene written for swipes works
    # with keys as it is. One with a UI moves its focus with them instead.
    let role = payload{"role"}.getStr()
    if role in ["next", "prev", "down", "up"]:
      # `result =`, not `return`: no alias follows a button, and an early
      # return is every live local's cleanup written out once more.
      let name = if role in ["next", "down"]: evForward else: evBack
      result = loop.deliver(EventEnvelope(id: eventIdOf(name), name: name, payload: newJObject(), origin: eoSystem, target: target,
        fromRender: fromRender), eventPolicy(name))
  # The old names are pointer events' (docs/events-contract.json `aliasOf`),
  # on every host: store scenes are immutable, and a touch scene written for
  # `mouseMove` runs on an ESP32's glass too.
  for index in 0 ..< eventAliasCount(delivery.name):
    let alias = eventAlias(delivery.name, index)
    if loop.listens(scene, alias):
      loop.runOnScene(scene, alias, aliasPayload(alias, payload), eventPolicy(alias), fromRender, delivery.origin)
      result = true

proc keyOf(delivery: InputDelivery): string =
  ## Which key a key event is about: its label, else its pin, else a
  ## keyboard's code.
  let p = delivery.payload
  if p.isNil or p.kind != JObject:
    return ""
  result = p{"label"}.getStr()
  if result.len == 0:
    let pin = p{"pin"}.getInt(-1)
    result = if pin >= 0: "#" & $pin else: "key:" & p{"code"}.getStr(p{"key"}.getStr())

proc wakesFor(loop: EventLoop, key: string): bool =
  ## Whether a key event is about a key that woke the screen, or a pair of
  ## keys one of which did (two keys together: "A+B").
  for k in loop.wakingKeys:
    if k == key:
      return true
    # A pair: "A+B", this key one of the two.
    let n = k.len
    if key.len > n and (key[n] == '+' and key.startsWith(k) or key[^(n + 1)] == '+' and key.endsWith(k)):
      return true

proc lockHintLeft*(loop: EventLoop, now = getMonoTime()): int64 =
  ## How long the marks a key or a touch brought still show (`icons:
  ## "touch"`), in monotonic ticks: when the lock's picture is to be drawn
  ## again, without them. 0 or less when none are up.
  if loop.locked and loop.lockIcons == liTouch: loop.lockHintUntil - now.ticks else: 0

proc lockMarksShown*(loop: EventLoop, now = getMonoTime()): bool =
  ## Whether a locked screen's picture carries its marks now (screen_lock.nim).
  loop.locked and (loop.lockIcons == liAlways or loop.lockHintLeft(now) > 0)

proc hintLock(loop: EventLoop) =
  ## Somebody pressed or touched a locked frame that hides its marks until
  ## then: they show for a while, so the frame says it is locked and what
  ## opens it. One more press while they show only keeps them longer.
  let now = getMonoTime()
  if not loop.lockMarksShown(now):
    loop.hintWanted = true
    loop.hintOwed = true
  loop.lockHintUntil = now.ticks + LockHintMs.int64 * 1_000_000

proc takeLockMarks*(loop: EventLoop, now = getMonoTime()): bool =
  ## A locked pass has its picture: whether the marks go on it. The ones a
  ## key or a touch asked for count their time from here, not from the key:
  ## the pass that brings them may have had the whole picture to draw first
  ## (a frame woken from its sleep, 11 s of a photo on a 13.3" panel), and
  ## marks whose time ran out before they were drawn were never seen.
  if loop.hintOwed:
    loop.hintOwed = false
    loop.lockHintUntil = now.ticks + LockHintMs.int64 * 1_000_000
  loop.lockMarksShown(now)

proc setLock(loop: EventLoop, locked: bool, payload: JsonNode, rule: int) =
  ## Locked as the `screenLock` payload says, by `rule` of the frame's map
  ## (-1: by none), or unlocked: what the hosts read.
  let look = if locked: payload else: nil
  loop.locked = locked
  inc loop.lockSerial
  loop.lockRule = if locked: rule else: -1
  loop.lockKeys = look{"keys"}
  loop.lockScene = look{"scene"}.getStr()
  # The marks are drawn where the keys are: a lock that does not say has none
  # to show, whatever its `icons`, and nothing at the frame wakes it for them.
  loop.lockIcons = if loop.lockKeys.isNil: liNever
    else: LockIcons(max(LockIconNames.find(look{"icons"}.getStr()), 0))
  loop.lockHintUntil = 0
  loop.hintOwed = false
  loop.lockStale = true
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
  loop.lockStale = false
  if touched and loop.lockIcons == liTouch:
    loop.hintLock()
    loop.hintWanted = false
    loop.host.requestRender()

proc takeLockStale*(loop: EventLoop): bool =
  ## Whether something asked for a picture since the lock's was drawn (the
  ## lock itself, a `render` from outside, a scene switched to): the pass
  ## draws it again. One that only puts the marks on or takes them off, or
  ## that the frame's own clock brought, finds it as it was.
  result = loop.lockStale
  loop.lockStale = false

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

proc processInput(loop: EventLoop, envelope: EventEnvelope): bool =
  ## What a person did, through the input state: the position every pointer
  ## event carries, the key a code means, the gestures, the button's role and
  ## action. A `preprocessed` envelope (a tick's `longPress`) is already that.
  var deliveries: seq[InputDelivery]
  if envelope.preprocessed:
    deliveries.add(InputDelivery(name: envelope.name, payload: envelope.payload, origin: envelope.origin))
  elif envelope.isStructInput:
    loop.inputState.applyInput(envelope.input, envelope.origin, envelope.tMono, deliveries)
  elif not loop.inputState.applyNamedInput(envelope.name, envelope.payload, envelope.origin,
      envelope.tMono, deliveries):
    return loop.deliver(envelope, eventPolicy(envelope.id))
  var
    lifted: seq[int]
    liftedKeys: seq[string]
  for delivery in deliveries:
    if delivery.name in [evGpio, evButton, evKeyDown, evKeyUp]:
      # A key pressed on a dark screen turns it on and goes nowhere else, as
      # a touch does: the Screen key's press does not turn it off again, a
      # Home key held opens no scene list in the dark. Only a key pressed at
      # the frame (its driver, or the ESP32 console's `event gpio` standing in
      # for it, origin system): a press sent over the API acts as it always did.
      let key = keyOf(delivery)
      let action = delivery.payload{"action"}.getStr()
      if not loop.displayOn and delivery.origin in {eoDriver, eoSystem} and not loop.wakesFor(key) and
          (delivery.name == evKeyDown or delivery.name == evGpio and action == "down" or
           delivery.name == evButton):
        loop.wake(envelope.target)
        if delivery.name != evButton:
          # Its up, press or hold follow; a `button` with no edges (a host
          # that sends presses) is all there is of it.
          loop.wakingKeys.add(key)
        result = true
        continue
      if loop.wakesFor(key):
        if delivery.name == evKeyUp or delivery.name == evGpio and action == "up":
          liftedKeys.add(key)
        continue
    if not loop.displayOn and delivery.name == evEdgeSwipe:
      # A swipe in from an edge on a dark screen wakes it too, and is no
      # swipe: its pointerDown was held back for the swipe (input_state), so
      # this is the first the dispatcher hears of that touch, and the rest of
      # it never comes. It opened the scene list in the dark (the UX bench,
      # the CrowPanel 2.8", 2026-11-27).
      loop.wake(envelope.target)
      result = true
      continue
    if loop.locked and delivery.origin in {eoDriver, eoSystem} and not loop.unlocks(delivery):
      # Locked: a key, a touch, a swipe or a shake at the frame goes nowhere
      # (sent over the API it acts as ever), but for the marks it brings up
      # where they wait for one: a finger down, or a key's press (a `button`,
      # which the keys let go of after the hold that locked it make none of).
      if loop.lockIcons == liTouch and delivery.name in [evPointerDown, evKeyDown, evButton]:
        loop.hintLock()
      continue
    let id = pointerIdOf(delivery)
    if id >= 0:
      # A touch on a dark screen turns it on, and nothing of that touch (its
      # moves, its release, the tap it makes) reaches the scene: nobody can
      # see what they would be pressing.
      if not loop.displayOn and delivery.name == evPointerDown:
        loop.wake(envelope.target)
        loop.waking.add(id)
        result = true
        continue
      if id in loop.waking:
        if delivery.name in [evPointerUp, evPointerCancel]:
          lifted.add(id)
        continue
    if loop.deliverInput(envelope.target, delivery, envelope.fromRender):
      result = true
  for id in lifted:
    loop.waking.keepItIf(it != id)
  for key in liftedKeys:
    loop.wakingKeys.keepItIf(it != key)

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
    loop.log(withEventPayload(%*{"event": "event:" & envelope.name, "origin": $envelope.origin},
      envelope.name, envelope.payload))

  if policy.class == ecDeviceCommand:
    loop.host.runtimeCommand(runtimeCommandOf(envelope.name).get(), envelope.payload)
    return true
  case envelope.id
  of eiRender:
    # A request, not a delivery: the scene hears "render" from the render pass.
    # Somebody outside the scene asking (the API, the cloud, a schedule, a
    # button, the preview) gets every embedded scene drawn anew, due or not;
    # the scene's own requests and the runtime's (a code drawn over the
    # picture) do not (scene_rhythm.nim).
    if envelope.origin notin {eoScene, eoSystem}:
      rhythmRequestFreshPass()
    if not loop.asleepTo(envelope.origin):
      loop.renderWanted = true
    result = true
  of eiSetCurrentScene:
    sceneWentBackTo = ""
    result = loop.selectScene(envelope)
    if result:
      loop.renderWanted = true
  of eiSceneSwitcher, eiSceneSettings:
    # Opening one is a choice; going back from one says so (`sceneWentBackTo`).
    sceneWentBackTo = ""
    if envelope.id == eiSceneSwitcher and envelope.payload{"stay"}.getBool():
      # The list is showing: pressed again (a Home pad touched twice), a Home
      # key does nothing, not even draw it again.
      let showing = loop.host.sceneFor(none(SceneId))
      if not showing.isNil and showing.id.string == SceneSwitcherId:
        return true
    # Where built-in scenes stay open as windows: one a scene, and the frame
    # page one of its own (`settingsWindows`). Safe mode's page as anywhere.
    if envelope.id == eiSceneSettings and builtInScenesStay and envelope.payload{"page"}.getStr() != "safe":
      result = loop.settingsWindows(envelope)
      if result:
        loop.renderWanted = true
      return
    result = loop.builtInScene(envelope,
      if envelope.id == eiSceneSwitcher: SceneSwitcherId else: SceneSettingsId)
    if result:
      loop.renderWanted = true
  of eiTurnOn, eiTurnOff:
    result = loop.setDisplay(envelope.id == eiTurnOn, envelope)
  of eiToggleScreen:
    result = loop.setDisplay(not loop.displayOn, envelope)
  of eiScreenLock:
    loop.setLock(not loop.locked, envelope.payload,
      if envelope.origin == eoEventMap: loop.lockRuleSeen else: -1)
    # Every panel draws again: the lock's picture, or the scene's own back.
    rhythmRequestFreshPass()
    loop.renderWanted = true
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
  if loop.draining:
    return 0
  loop.draining = true
  try:
    if loop.inputState.pointerInputLost:
      # The lane dropped pointer input: whatever is down lets go, ahead of
      # everything else, so a drag does not resume from a position it never had.
      var cancels: seq[InputDelivery]
      loop.inputState.cancelPointers(eoDriver, cancels)
      for cancel in cancels:
        discard loop.deliverInput(none(SceneId), cancel, false)
    while result < budget and loop.pending > 0:
      let envelope = if loop.main.len > 0: loop.main.popFirst() else: loop.input.popFirst()
      inc result
      loop.handlingFromRender = envelope.fromRender
      try:
        let ok = loop.process(envelope)
        if loop.watching and envelope.seq == loop.watchSeq:
          loop.watchedOk = ok
      except Exception as e:
        if loop.watching and envelope.seq == loop.watchSeq:
          loop.watchedOk = false
        loop.log(%*{"event": "event:error", "name": envelope.name, "error": e.msg,
          "stacktrace": e.getStackTrace()})
      finally:
        loop.handlingFromRender = false
  finally:
    loop.draining = false
  if loop.renderWanted or loop.hintWanted:
    # Asked for a picture: a locked screen draws its lock's again. Its marks
    # alone coming up (`hintLock`) leaves that picture as it is.
    if loop.renderWanted:
      loop.lockStale = true
    loop.renderWanted = false
    loop.hintWanted = false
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
  if loop.input.len == 0:
    loop.inputState.tick(now, made)
  if uiTimersPending():
    let current = loop.host.sceneFor(none(SceneId))
    if not current.isNil and uiTimerDue(current.id.string, now):
      var queued = false
      for envelope in loop.input:
        if envelope.id == eiUiTimer:
          queued = true
          break
      if not queued:
        made.add(InputDelivery(name: evUiTimer, payload: newJObject(), origin: eoSystem))
  for delivery in made:
    if loop.input.len >= loop.laneCapacity:
      inc loop.dropped
      continue
    loop.input.addLast(EventEnvelope(id: eventIdOf(delivery.name), name: delivery.name, payload: delivery.payload, origin: delivery.origin,
      seq: loop.nextSeq, tMono: now, preprocessed: true))
    inc loop.nextSeq
    inc result

proc resetAfterAbort*(loop: EventLoop) =
  ## After an out-of-memory abort (single_scene_host.recoverAbortedRun): the
  ## longjmp skipped the `finally`s above. Left set, `draining` turned every
  ## later drain into a no-op, so no event reached a scene again, and
  ## `hostRunDepth` marked everything dispatched from then on as coming from
  ## a render. The queue itself is intact; what is still in it is delivered.
  loop.draining = false
  loop.handlingFromRender = false
  loop.hostRunDepth = 0
  loop.watching = false
  # A run on the access key's event that never came back: the frame page's
  # hooks, which `runOnScene` holds for such a run.
  offerFramePage()

template hostRun*(loop: EventLoop, body: untyped) =
  ## Around the host's own runs of a scene — its render, its init — so that
  ## what they dispatch is known to come from there (see `hostRunDepth`).
  inc loop.hostRunDepth
  try:
    body
  finally:
    dec loop.hostRunDepth

proc dispatchNow*(loop: EventLoop, origin: EventOrigin, name: string, payload: JsonNode,
                  budget = DefaultDrainBudget): bool =
  ## `enqueue` and `drain`, for a host with one task and a caller waiting on an
  ## answer (an HTTP request, a console command). False when the event came to
  ## nothing — refused, no such scene; true when it ran, or is still queued
  ## behind a run in progress.
  loop.watching = true
  loop.watchSeq = loop.nextSeq
  loop.watchedOk = true
  let droppedBefore = loop.dropped
  loop.enqueue(origin, name, payload)
  discard loop.drain(budget)
  loop.watching = false
  loop.watchedOk and loop.dropped == droppedBefore

proc dispatchInputNow*(loop: EventLoop, origin: EventOrigin, event: sink InputEvent,
                       budget = DefaultDrainBudget): bool =
  ## `dispatchNow` for an input event a device made (input_event.nim).
  loop.watching = true
  loop.watchSeq = loop.nextSeq
  loop.watchedOk = true
  let droppedBefore = loop.dropped
  loop.enqueueInput(origin, event)
  discard loop.drain(budget)
  loop.watching = false
  loop.watchedOk and loop.dropped == droppedBefore

proc deliverLifecycle*(loop: EventLoop, scene: FrameScene, event: string, payload: JsonNode) =
  ## `open` and `close`: said by the host at the moment they are true, so they
  ## are not queued — a `close` has to reach the scene before it is gone. What
  ## their listeners dispatch is queued like anything else, and `open` renders
  ## by the same rule as any event (the host is about to render anyway).
  if scene.isNil:
    return
  if eventIsLogged(event):
    loop.log(withEventPayload(%*{"event": "event:" & event, "origin": $eoSystem,
      "sceneId": scene.id.string}, event, payload))
  loop.hostRun:
    try:
      loop.host.runScene(scene, event, payload)
    except Exception as e:
      loop.log(%*{"event": "event:error", "name": event, "error": e.msg,
        "stacktrace": e.getStackTrace()})
