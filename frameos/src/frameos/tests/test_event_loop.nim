import std/[json, monotimes, options, os, strutils, tables, times]
import ../channels
import ../driver_abi
import ../event_loop
import ../events
import ../input_state
import ../interpreter
import ../layout_choice
import ../scene_code_hooks
import ../scene_store_hooks
import ../types
import frameos/scene_listing
from frameos/scenes import cleanupSceneTableRuntime
from system/apps import systemSceneExport
import ../frame_settings_hooks

# The runner of docs/event-fixtures.json's `dispatcher` section: the shared
# dispatcher (event_loop.nim) with a recording host around the real
# interpreter. What is held here holds on every host, because the Linux runner,
# the ESP32 runtime and the wasm preview all compile this one module and supply
# nothing but an `EventHost` — queueing, the origin allow-list, the
# command/event split and the render rule are not theirs to have opinions on.
#
# "Add a case there first; a runner that disagrees is the bug."

const fixturesPath = currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "docs" / "event-fixtures.json"
let fixtures = parseFile(fixturesPath)

proc originOf(name: string): EventOrigin =
  for origin in EventOrigin:
    if $origin == name:
      return origin
  doAssert false, "unknown origin in fixtures: " & name

proc testConfig(): FrameConfig =
  FrameConfig(width: 4, height: 3, rotate: 0, scalingMode: "cover", debug: false, saveAssets: %*false)

proc testLogger(config: FrameConfig, sink: ref seq[JsonNode]): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    sink[].add(payload)
  logger.enable = proc() =
    logger.enabled = true
  logger.disable = proc() =
    logger.enabled = false
  logger

type RecordingHost = ref object
  ## What a host is, reduced to what the dispatcher can see of it.
  config: FrameConfig
  logger: Logger
  scenes: Table[SceneId, FrameScene]
  current: SceneId
  order: seq[SceneId] ## the case's scene list, in its order (`setCurrentScene {direction}`)
  trace: seq[string]
  pinned: seq[string] ## `run` lines the step pins with their payload
  loop: EventLoop

proc sceneName(scene: FrameScene): string =
  ## Its id's last part; a scene's own settings window, `sceneSettings#` and
  ## its scene's.
  let owner = settingsWindowScene(scene.id.string)
  if owner.len > 0: "sceneSettings#" & owner.rsplit("/", maxsplit = 1)[^1]
  else: scene.id.string.rsplit("/", maxsplit = 1)[^1]

proc builtIn(sceneId: string): ExportedInterpretedScene =
  ## The runtime's own scene at `sceneId`, as every host picks it.
  systemSceneExport(if isSceneSettings(sceneId): sceneId else: SceneSwitcherId)

proc sceneInstance(host: RecordingHost, sceneId: SceneId): FrameScene =
  if not host.scenes.hasKey(sceneId):
    host.loop.hostRun:
      # The scene switcher is the runtime's own, built by its export as every
      # host builds it (scenes.nim's system scenes, single_scene_host).
      host.scenes[sceneId] =
        if isBuiltInScene(sceneId.string): builtIn(sceneId.string).init(sceneId, host.config, host.logger, %*{})
        else: init(sceneId, host.config, host.logger, %*{})
  host.scenes[sceneId]

proc runOn(scene: FrameScene, event: string, payload: JsonNode) =
  let context = ExecutionContext(scene: scene, event: event, payload: payload,
    hasImage: false, loopIndex: 0, loopKey: ".")
  if isBuiltInScene(scene.id.string): builtIn(scene.id.string).runEvent(scene, context)
  else: runEvent(scene, context)

# The scene switcher's tiles: the running case's scene list, as each host
# lists the scenes `setCurrentScene {direction}` walks.
var caseOrder: seq[SceneId]
sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    for sceneId in caseOrder:
      result.add SwitcherEntry(id: sceneId.string, name: sceneId.string)

proc newRecordingHost(sceneId: SceneId, logs: ref seq[JsonNode]): RecordingHost =
  let host = RecordingHost(config: testConfig(), current: sceneId, scenes: initTable[SceneId, FrameScene]())
  host.logger = testLogger(host.config, logs)
  host.loop = newEventLoop(EventHost(
    requestRender: proc () = host.trace.add("render"),
    selectScene: proc (payload: JsonNode): bool =
      let next = payload{"sceneId"}.getStr().SceneId
      if next.string.len == 0 and isBuiltInScene(host.current.string):
        # A built-in scene let go with nothing to go back to: no scene, as
        # single_scene_host.nim does on an ESP32 given none yet.
        host.trace.add("select none")
        host.loop.deliverLifecycle(host.sceneInstance(host.current), "close", %*{})
        host.current = SceneId("")
        return true
      if not getInterpretedScenes().hasKey(next) and not getUploadedInterpretedScenes().hasKey(next) and
          not isBuiltInScene(next.string):
        host.trace.add("select " & next.string & " failed")
        return false
      if next == host.current:
        return false
      host.trace.add("select " & next.string)
      if host.current.string.len > 0:
        host.loop.deliverLifecycle(host.sceneInstance(host.current), "close", %*{})
      host.current = next
      # The switch's `state`, before "open", as runner.nim and
      # single_scene_host.nim hand it over.
      if hasStatePayload(payload):
        host.loop.host.runScene(host.sceneInstance(next), "setCurrentScene", payload)
      host.loop.deliverLifecycle(host.sceneInstance(next), "open", %*{"sceneId": next.string})
      true,
    displayPower: proc (on: bool) = host.trace.add("power " & (if on: "on" else: "off")),
    runtimeCommand: proc (command: RuntimeCommand, payload: JsonNode) = host.trace.add("command " & $command),
    sceneFor: proc (target: Option[SceneId]): FrameScene =
      let sceneId = if target.isSome: target.get() else: host.current
      # A case with no scene (`"scene": ""`): a frame given none yet.
      if sceneId.string.len == 0: nil else: host.sceneInstance(sceneId),
    runScene: proc (scene: FrameScene, event: string, payload: JsonNode) =
      let line = "run " & sceneName(scene) & " " & event
      # When an input event was seen (`atMs`) is the runner's clock: a pinned
      # payload is the rest of it.
      var shown = payload
      if not payload.isNil and payload.kind == JObject and payload.hasKey("atMs"):
        shown = payload.copy()
        shown.delete("atMs")
      let pinned = line & " " & $shown
      host.trace.add(if pinned in host.pinned: pinned else: line)
      runOn(scene, event, payload),
    # Input reaches a scene only under the names it listens for (runner.nim and
    # single_scene_host.nim answer the same way): a `run` line is a listener.
    sceneListens: proc (scene: FrameScene, event: string): bool = sceneListensTo(scene, event),
    sceneOrder: proc (): seq[SceneId] = host.order,
    sceneCategory: proc (sceneId: SceneId, at: int): string = getUploadedInterpretedScenes()[sceneId].category,
    keyboardAt: proc (x, y: int): bool = sceneKeyboardAt(host.current, x, y),
    log: proc (entry: JsonNode) =
      if entry{"event"}.getStr() == "event:refused":
        host.trace.add("refused " & entry["name"].getStr() & " " & entry["origin"].getStr() & " " &
          entry["reason"].getStr())
      elif entry{"event"}.getStr() == "event:mapped":
        # "mapped frame button -> setCurrentScene", "mapped scene button"
        var line = "mapped " & entry["scope"].getStr() & " " & entry["name"].getStr()
        if entry.hasKey("emit"):
          line.add(" -> " & entry["emit"].getStr())
        host.trace.add(line),
  ), host.config)
  # On the thread that owns a dispatcher, a scene's dispatch goes straight into
  # its queue (channels.nim) — as on the runner thread.
  let loop = host.loop
  localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
    {.cast(gcsafe).}:
      loop.enqueue(origin, event, payload, scene)
  host

block dispatcher:
  var allScenes = newJArray()
  for c in fixtures["dispatcher"]["cases"]:
    for scene in c["scenes"]:
      allScenes.add(scene)
  setUploadedInterpretedScenes(buildInterpretedScenes(parseInterpretedSceneInputs($allScenes)))
  resetInterpretedScenes()

  var ran = 0
  for c in fixtures["dispatcher"]["cases"]:
    let name = c["name"].getStr()
    let logs = new(seq[JsonNode])
    chooseLayout("") # safe mode's case writes the frame's own choice
    let host = newRecordingHost(c["scene"].getStr().SceneId, logs)
    for scene in c["scenes"]:
      host.order.add(scene["id"].getStr().SceneId)
    caseOrder = host.order
    # The frame's own event map (frame.json `eventMap`), when the case has one.
    host.config.eventMap = c{"frameEventMap"}
    # A host whose built-in scenes stay open as windows (a desktop layout).
    builtInScenesStay = c{"windows"}.getBool()
    if host.current.string.len > 0:
      discard host.sceneInstance(host.current)
    discard host.loop.drain() # what `init` dispatched is not this case's subject
    for index, step in c["steps"].getElems():
      let where = name & ", step " & $(index + 1)
      if c{"desktop"}.getBool():
        # The scene in front wears a desktop with a window open.
        host.sceneInstance(host.current).wornLayout = InterpretedFrameScene(id: "layouts/desktop".SceneId,
          state: %*{"openScenes": [host.current.string]})
      host.trace.setLen(0)
      host.pinned.setLen(0)
      if step.hasKey("trace"):
        for line in step["trace"]:
          if line.getStr().startsWith("run ") and line.getStr().count(' ') > 2:
            host.pinned.add(line.getStr())

      # The host dimmed the glass (an ESP32's dim after idle) before this step.
      if step.hasKey("dimmed"):
        host.loop.dimmed = step["dimmed"].getBool()
      var handled = 0
      if step{"renderPass"}.getBool():
        let scene = host.sceneInstance(host.current)
        host.trace.add("pass " & sceneName(scene))
        host.loop.hostRun:
          runEvent(scene, ExecutionContext(scene: scene, event: "render", payload: %*{},
            hasImage: false, loopIndex: 0, loopKey: "."))
      else:
        for send in step["send"]:
          host.loop.enqueue(originOf(send["origin"].getStr()), send["event"].getStr(),
            (if send{"payload"}.isNil: %*{} else: copy(send["payload"])))
      handled = host.loop.drain(step{"budget"}.getInt(DefaultDrainBudget))

      if step.hasKey("trace"):
        var expected: seq[string]
        for line in step["trace"]:
          expected.add(line.getStr())
        doAssert host.trace == expected, where & ":\n  got      " & $host.trace & "\n  expected " & $expected
      if step.hasKey("handled"):
        doAssert handled == step["handled"].getInt(), where & ": drained " & $handled
      if step.hasKey("pending"):
        doAssert host.loop.pending == step["pending"].getInt(), where & ": " & $host.loop.pending & " still queued"
      if step.hasKey("current"):
        doAssert host.current.string == step["current"].getStr(), where & ": current scene is " & host.current.string
      if step.hasKey("state"):
        let state = host.sceneInstance(host.current).state
        for key, value in step["state"]:
          if value.kind == JNull:
            # Unset: absent, or null as a JS app's `frameos.setState(key, null)` leaves it.
            doAssert state{key}.isNil or state{key}.kind == JNull, where & ": state." & key & " is set: " & $state
          else:
            doAssert state{key} == value, where & ": state." & key & " = " & $state{key}
    # Let go of, as a host does: the switchers of the cases before would fill
    # the one small runtime they share, and the next case's would not run.
    cleanupSceneTableRuntime(host.scenes)
    # Leave nothing queued for the next case's loop to be blamed for.
    localEventSink = nil
    builtInScenesStay = false
    inc ran
  doAssert ran >= 10

# ---------------------------------------------------------- the queue itself

block dispatch_now_reports_what_came_of_it:
  let logs = new(seq[JsonNode])
  let host = newRecordingHost("fixtures/dispatcher/command".SceneId, logs)
  doAssert host.loop.dispatchNow(eoHttpAdmin, "reload", %*{})
  doAssert not host.loop.dispatchNow(eoHttpWrite, "reload", %*{}), "a refused event came to nothing"
  doAssert not host.loop.dispatchNow(eoHttpWrite, "setCurrentScene", %*{"sceneId": "fixtures/dispatcher/nowhere"})
  localEventSink = nil

block the_frame_page_is_withheld_from_a_run_on_the_access_keys_event:
  # The HTTP write door (origin `http:write`: the frame access key, `public`
  # access) is for scenes. While a scene runs on an event from it the frame
  # offers no page (frame_settings_hooks.nim): the hooks every reader asks
  # are nil, so neither the frame page nor an app with `frameos.frame` (a
  # terminal) restarts, updates or re-joins the frame on what the key sent.
  # Any other origin runs with the page as the host offers it.
  let logs = new(seq[JsonNode])
  let host = newRecordingHost("fixtures/dispatcher/voiceKey".SceneId, logs)
  discard host.sceneInstance(host.current)
  discard host.loop.drain()
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} = newJObject()
  frameSettingsApply = proc (changes: JsonNode) {.nimcall, gcsafe, raises: [].} = discard
  frameSettingsAction = proc (action: string) {.nimcall, gcsafe, raises: [].} = discard
  sceneCode = proc (asker, op, arg: string): string {.nimcall, gcsafe, raises: [].} = ""
  sceneStoreAction = proc (asker, action, args: string) {.nimcall, gcsafe, raises: [].} = discard
  var offered: seq[bool]
  let run = host.loop.host.runScene
  host.loop.host.runScene = proc (scene: FrameScene, event: string, payload: JsonNode) =
    offered.add(not frameSettingsRead.isNil and not frameSettingsApply.isNil and not frameSettingsAction.isNil)
    # The code host and the store's actions go with the page.
    doAssert sceneCode.isNil == frameSettingsRead.isNil
    doAssert sceneStoreAction.isNil == frameSettingsRead.isNil
    doAssert framePageWithheld == frameSettingsRead.isNil
    run(scene, event, payload)
  for origin in [eoHttpWrite, eoDriver, eoHttpAdmin, eoHttpWrite]:
    host.loop.enqueue(origin, "button", %*{"label": "REFRESH", "action": "press"})
    discard host.loop.drain()
  doAssert offered == @[false, true, true, false], $offered
  # Nor on input a scene made up, for whichever scene shows by then: what it
  # presses is not somebody at the frame.
  offered.setLen(0)
  for (origin, event, payload) in [
      (eoScene, "button", %*{"label": "REFRESH", "action": "press"}),
      (eoScene, "uiAction", %*{"target": "2:1", "do": "tap"}),
      (eoScene, "setSceneState", %*{"state": {}}),
      (eoHttpAdmin, "uiAction", %*{"target": "2:1", "do": "tap"})]:
    host.loop.enqueue(origin, event, payload)
    discard host.loop.drain()
  doAssert offered == @[false, false, true, true], $offered
  # Back as they were once the run is over...
  doAssert not framePageWithheld
  doAssert not frameSettingsRead.isNil and not frameSettingsApply.isNil and not frameSettingsAction.isNil
  # ...and after a run that never came back (an ESP32's out-of-memory abort
  # jumps over every `finally`): the host's recovery puts them back.
  withholdFramePage()
  doAssert frameSettingsRead.isNil
  host.loop.resetAfterAbort()
  doAssert not framePageWithheld and not frameSettingsRead.isNil
  doAssert not sceneCode.isNil and not sceneStoreAction.isNil
  frameSettingsRead = nil
  frameSettingsApply = nil
  frameSettingsAction = nil
  sceneCode = nil
  sceneStoreAction = nil
  localEventSink = nil

block a_tap_with_no_scene_goes_to_the_status_screen:
  # An ESP32 given no scene yet: its status screen has a button
  # (embedded_scene.nim), and nothing but a tap reaches it.
  let logs = new(seq[JsonNode])
  let host = newRecordingHost(SceneId(""), logs)
  var taps: seq[(int, int)]
  host.loop.host.tapNoScene = proc (x, y: int): bool =
    taps.add((x, y))
    true
  for event in ["pointerDown", "pointerUp"]:
    host.loop.enqueue(eoDriver, event, %*{"x": 32767, "y": 32767, "button": 0}) # the panel's far corner, as a driver says it
  discard host.loop.drain()
  doAssert taps == @[(3, 2)], $taps

block back_from_the_settings_opened_over_the_hotspots_screen:
  # "Set up Wi-Fi here" on the setup hotspot's screen opens the frame page
  # over it: Back goes to a scene of the frame's, or the status screen.
  let logs = new(seq[JsonNode])
  for (order, back) in [(@["fixtures/dispatcher/voiceKey"], "fixtures/dispatcher/voiceKey"), (newSeq[string](), "system/index")]:
    let host = newRecordingHost("fixtures/dispatcher/voiceKey".SceneId, logs)
    for id in order: host.order.add(id.SceneId)
    discard host.loop.dispatchNow(eoScene, "sceneSettings", %*{"page": "frame"})
    discard host.loop.drain()
    host.sceneInstance(host.current).state["from"] = %"system/wifiHotspot"
    host.trace.setLen(0)
    discard host.loop.dispatchNow(eoScene, "sceneSettings", %*{"page": "frame"})
    discard host.loop.drain()
    doAssert host.trace.len > 0 and host.trace[0].startsWith("select " & back), $host.trace
  localEventSink = nil

block a_payload_is_an_object:
  # `payload{"state"}` is nil without the key, and `.kind` on nil took an ESP32
  # down on the bench (a scene's setCurrentScene carries no state). Hosts ask
  # hasStatePayload; and a payload that is not an object never reaches them.
  doAssert not hasStatePayload(nil)
  doAssert not hasStatePayload(%*{"sceneId": "a"})
  doAssert not hasStatePayload(%*{"state": "text"})
  doAssert not hasStatePayload(%*[1, 2])
  doAssert hasStatePayload(%*{"sceneId": "a", "state": {}})
  let logs = new(seq[JsonNode])
  let host = newRecordingHost("fixtures/dispatcher/lanes".SceneId, logs)
  host.pinned = @["""run lanes button {"pin":-1,"label":"","role":"","action":"press"}"""]
  host.loop.enqueue(eoHttpWrite, "button", %*[1, 2, 3])
  host.loop.enqueue(eoHttpWrite, "setCurrentScene", %*"fixtures/dispatcher/command")
  discard host.loop.drain()
  # (the main lane runs ahead of input; a button with nothing in it is a press of pin -1)
  doAssert host.trace == @["select  failed", """run lanes button {"pin":-1,"label":"","role":"","action":"press"}"""], $host.trace
  localEventSink = nil

block the_hosts_keyboard_reaches_the_input_state:
  # Where the host says its keyboard on the screen is, a press at the edge is
  # a key at once, not held for an edge swipe (input_state.nim).
  let loop = newEventLoop(EventHost(keyboardAt: proc (x, y: int): bool = y >= 300),
    FrameConfig(width: 480, height: 480, rotate: 0, scalingMode: "cover", saveAssets: %*false))
  var output: seq[InputDelivery]
  let right = PointerWireMax - 10
  discard loop.inputState.applyNamedInput("pointerDown", %*{"x": right, "y": PointerWireMax - 10,
    "pointerId": 1, "pointerType": "touch", "button": 0, "buttons": 1}, eoDriver, getMonoTime(), output)
  doAssert output.len == 1 and output[0].name == "pointerDown", $output.len
  output.setLen(0)
  discard loop.inputState.applyNamedInput("pointerDown", %*{"x": right, "y": 10,
    "pointerId": 2, "pointerType": "touch", "button": 0, "buttons": 1}, eoDriver, getMonoTime(), output)
  doAssert output.len == 0, "above it, the edge holds the press"

block a_full_lane_drops_and_counts:
  let logs = new(seq[JsonNode])
  let host = newRecordingHost("fixtures/dispatcher/lanes".SceneId, logs)
  host.loop.laneCapacity = 3
  for i in 0 ..< 5:
    host.loop.enqueue(eoDriver, "gpio", %*{"pin": i, "label": "A", "level": 0})
  doAssert host.loop.pending == 3
  doAssert host.loop.dropped == 2
  # A move still coalesces into a full lane: it takes the slot of the move before it.
  discard host.loop.drain()
  for i in 0 ..< 3:
    host.loop.enqueue(eoDriver, "mouseMove", %*{"x": i, "y": i})
  doAssert host.loop.pending == 1
  localEventSink = nil

block a_long_wait_keeps_the_drags_shape_in_bounded_points:
  # A drag that piles up while a scene is busy: every move it replaced is in
  # `points`, thinned past MovePointsMax pairs, the newest kept.
  let logs = new(seq[JsonNode])
  let host = newRecordingHost("fixtures/dispatcher/points".SceneId, logs)
  for i in 0 ..< 200:
    host.loop.enqueue(eoDriver, "pointerMove", %*{"x": i * 100, "y": 0, "pointerId": 1, "pointerType": "touch"})
  doAssert host.loop.pending == 1
  let payload = host.loop.inputLaneForTest()[0].payload
  let points = payload["points"]
  doAssert points.len div 2 <= MovePointsMax and points.len div 2 > MovePointsMax div 2, $points.len
  doAssert points[0].getInt() == 0 # the first move stays
  doAssert points[^2].getInt() == 199 * 100 - 100 # the one before this move stays
  var last = -1
  for i in 0 ..< points.len div 2:
    doAssert points[2 * i].getInt() > last # in order, oldest first
    last = points[2 * i].getInt()
  discard host.loop.drain()
  localEventSink = nil

block a_drivers_coalesced_moves_carry_their_positions:
  # A driver's structs (the Linux evdev path, the ESP32's touch): no JSON
  # until delivery, on every host.
  let loop = newEventLoop(EventHost(), FrameConfig(width: 800, height: 480, rotate: 0, scalingMode: "cover",
    saveAssets: %*false))
  for i in 0 ..< 4:
    loop.enqueueInput(eoDriver, DriverInputEvent(kind: ord(dikPointerAbs).cint, pointerId: 1,
      pointerType: ord(dptTouch).cint, x: cint(PointerWireMax div 8 * (i + 1)), y: cint(PointerWireMax div 2)))
  doAssert loop.pending == 1
  let envelope = loop.inputLaneForTest()[0]
  doAssert envelope.id == eiPointerMove and envelope.input.trail.len == 6
  var output: seq[InputDelivery]
  loop.inputState.applyInput(envelope.input, eoDriver, getMonoTime(), output)
  doAssert output.len == 1 and output[0].name == "pointerMove"
  doAssert output[0].payload["x"].getInt() == 399
  doAssert output[0].payload["points"] == %*[99, 239, 199, 239, 299, 239], $output[0].payload

block a_move_that_carries_a_trail_keeps_it_when_coalesced:
  # The ESP32's touch queue coalesces moves into a trail of its own before the
  # dispatcher does: both trails go on, oldest first, then the replaced move.
  let loop = newEventLoop(EventHost(), FrameConfig(width: 800, height: 480, rotate: 0, scalingMode: "cover",
    saveAssets: %*false))
  let w = PointerWireMax div 8
  loop.enqueueInput(eoDriver, InputEvent(id: eiPointerMove, flags: {ifPosition}, pointerType: 1, pointerId: 1,
    x: int32(2 * w), y: int32(4 * w), trail: @[int32(w), int32(4 * w)], action: -1))
  loop.enqueueInput(eoDriver, InputEvent(id: eiPointerMove, flags: {ifPosition}, pointerType: 1, pointerId: 1,
    x: int32(4 * w), y: int32(4 * w), trail: @[int32(3 * w), int32(4 * w)], action: -1))
  doAssert loop.pending == 1
  doAssert loop.inputLaneForTest()[0].input.trail == @[int32(w), int32(4 * w), int32(2 * w), int32(4 * w),
    int32(3 * w), int32(4 * w)]

block a_pair_a_rule_names_is_one_key_without_a_back_rule:
  # The Sticky's map (docs/buttons.md "The screen lock"): UP and DOWN held
  # together are its lock, and no rule makes any pair Back. The pair still
  # forms, because a rule names it; held, it locks; held again, it unlocks.
  var renders = 0
  let config = FrameConfig(width: 800, height: 480, rotate: 270, scalingMode: "cover", saveAssets: %*false,
    eventMap: %*[{"event": "button", "match": {"label": "DOWN+UP", "action": "longPress"}, "emit": "screenLock",
      "as": {"keys": [[0.26, 0], [0.38, 0]]}}])
  var lockHost = EventHost()
  lockHost.requestRender = proc () = inc renders
  # The host hears of it before the render that shows it (a light goes out).
  var told: seq[(bool, int)]
  lockHost.screenLocked = proc (locked: bool) = told.add((locked, renders))
  lockHost.sceneFor = proc (target: Option[SceneId]): FrameScene = nil
  lockHost.log = proc (entry: JsonNode) = discard
  let loop = newEventLoop(lockHost, config)
  proc hold(loop: EventLoop) =
    loop.enqueue(eoDriver, "gpio", %*{"pin": 5, "label": "UP", "action": "down", "level": 0})
    loop.enqueue(eoDriver, "gpio", %*{"pin": 6, "label": "DOWN", "action": "down", "level": 0})
    discard loop.drain()
    discard loop.tick(getMonoTime() + initDuration(milliseconds = 1500))
    discard loop.drain()
    loop.enqueue(eoDriver, "gpio", %*{"pin": 5, "label": "UP", "action": "up", "level": 1})
    loop.enqueue(eoDriver, "gpio", %*{"pin": 6, "label": "DOWN", "action": "up", "level": 1})
    discard loop.drain()
  loop.hold()
  doAssert loop.locked and renders == 1
  doAssert loop.lockKeys == %*[[0.26, 0], [0.38, 0]]
  loop.hold()
  doAssert not loop.locked and renders == 2
  doAssert told == @[(true, 0), (false, 1)]

block the_keys_that_woke_the_screen_are_a_bounded_list:
  # A key pressed on a dark screen turns it on, and nothing of that press
  # reaches the scene until the key is up. The rules keep eight such keys
  # (dispatch/fos_dispatch.h), as many as the input state follows: one more
  # takes the place of the oldest, whose release never came. And a key is
  # told from another by the first 47 bytes of its name.
  var heard: seq[string]
  let scene = InterpretedFrameScene(id: SceneId("woken"), state: %*{})
  var wakeHost = EventHost()
  wakeHost.requestRender = proc () = discard
  wakeHost.displayPower = proc (on: bool) = discard
  wakeHost.sceneFor = proc (target: Option[SceneId]): FrameScene = scene
  wakeHost.runScene = proc (scene: FrameScene, event: string, payload: JsonNode) =
    if event == "gpio":
      heard.add(payload{"label"}.getStr() & " " & payload{"action"}.getStr())
  wakeHost.log = proc (entry: JsonNode) = discard
  let loop = newEventLoop(wakeHost, FrameConfig(width: 800, height: 480, scalingMode: "cover", saveAssets: %*false))
  proc key(loop: EventLoop, pin: int, label, action: string) =
    loop.enqueue(eoDriver, "gpio", %*{"pin": pin, "label": label, "action": action,
      "level": (if action == "down": 0 else: 1)})
    discard loop.drain()
  for i in 1 .. 9:
    doAssert loop.dispatchNow(eoSystem, "turnOff", %*{})
    doAssert not loop.displayOn
    loop.key(i, "K" & $i, "down")
    doAssert loop.displayOn
  doAssert heard.len == 0, $heard # nine presses, each the screen's
  loop.key(9, "K9", "up")
  loop.key(2, "K2", "up")
  doAssert heard.len == 0, $heard # and so is the rest of each
  loop.key(1, "K1", "up")
  doAssert heard == @["K1 up"], $heard # the first: forgotten when the ninth came
  loop.key(9, "K9", "down")
  doAssert heard == @["K1 up", "K9 down"], $heard # up again, a key like any other
  loop.key(9, "K9", "up")
  heard.setLen(0)
  let long = repeat('x', 60)
  doAssert loop.dispatchNow(eoSystem, "turnOff", %*{})
  loop.key(20, long & "A", "down")
  loop.key(21, long & "B", "up")
  doAssert heard.len == 0, $heard # the same 47 bytes: the key that woke it, coming up
  loop.key(20, long & "A", "up")
  doAssert heard == @[long & "A up"]

block the_marks_come_at_a_press_and_not_as_the_locking_keys_are_let_go:
  # `icons: "touch"`: the marks show after a key or a touch at the locked
  # frame. The two keys whose hold locked it are let go a moment later, and
  # that is nobody pressing anything: no marks, no second picture.
  var renders = 0
  let config = FrameConfig(width: 800, height: 480, rotate: 270, scalingMode: "cover", saveAssets: %*false,
    eventMap: %*[{"event": "button", "match": {"label": "DOWN+UP", "action": "longPress"}, "emit": "screenLock",
      "as": {"keys": [[0.26, 0], [0.38, 0]], "icons": "touch"}}])
  var lockHost = EventHost()
  lockHost.requestRender = proc () = inc renders
  lockHost.sceneFor = proc (target: Option[SceneId]): FrameScene = nil
  lockHost.log = proc (entry: JsonNode) = discard
  let loop = newEventLoop(lockHost, config)
  loop.enqueue(eoDriver, "gpio", %*{"pin": 5, "label": "UP", "action": "down", "level": 0})
  loop.enqueue(eoDriver, "gpio", %*{"pin": 6, "label": "DOWN", "action": "down", "level": 0})
  discard loop.drain()
  discard loop.tick(getMonoTime() + initDuration(milliseconds = 1500))
  discard loop.drain()
  doAssert loop.locked and renders == 1
  doAssert loop.lockRule == 0, "the rule of the frame's map whose press locked it"
  doAssert loop.lockIcons == liTouch and loop.lockWakes == "", "marks at a touch: anything wakes it"
  doAssert loop.takeLockStale()
  loop.enqueue(eoDriver, "gpio", %*{"pin": 5, "label": "UP", "action": "up", "level": 1})
  loop.enqueue(eoDriver, "gpio", %*{"pin": 6, "label": "DOWN", "action": "up", "level": 1})
  discard loop.drain()
  doAssert renders == 1 and not loop.lockMarksShown(), "letting go of the keys that locked it brings no marks"
  # A key at the locked frame brings them, once it is a press.
  loop.enqueue(eoDriver, "gpio", %*{"pin": 4, "label": "AI", "action": "down", "level": 0})
  discard loop.drain()
  doAssert renders == 1 and not loop.lockMarksShown()
  loop.enqueue(eoDriver, "gpio", %*{"pin": 4, "label": "AI", "action": "up", "level": 1})
  discard loop.drain()
  doAssert loop.locked and renders == 2 and loop.lockMarksShown()
  doAssert not loop.takeLockStale(), "the marks alone: the lock's picture stays as it is"

block what_a_host_that_sleeps_locked_reads_off_the_loop:
  # A locked frame sleeps (docs/buttons.md "The screen lock"), and an ESP32's
  # deep sleep ends the runtime: the firmware keeps which rule of the frame's
  # map locked it and that rule's keys, which alone wake it, and locks the
  # next runtime by that rule before a key reaches it.
  var renders = 0
  let config = FrameConfig(width: 800, height: 480, rotate: 270, scalingMode: "cover", saveAssets: %*false,
    eventMap: %*[
      {"event": "button", "match": {"label": "AI", "action": "longPress"}, "emit": "render", "as": {}},
      {"event": "button", "match": {"label": "DOWN+UP", "action": "longPress"}, "emit": "screenLock",
        "as": {"keys": [[0.26, 0], [0.38, 0]], "scene": "lock-scene", "icons": "never"}}])
  var lockHost = EventHost()
  lockHost.requestRender = proc () = inc renders
  var told: seq[bool]
  lockHost.screenLocked = proc (locked: bool) = told.add locked
  lockHost.sceneFor = proc (target: Option[SceneId]): FrameScene = nil
  lockHost.log = proc (entry: JsonNode) = discard
  let loop = newEventLoop(lockHost, config)
  doAssert loop.lockRule == -1 and loop.lockWakes == "", "not locked: by no rule, and no keys to wake for"
  doAssert not loop.takeLockStale(), "nothing to draw for a lock there is not"
  # Another rule's press on its way with the lock's does not take its place.
  loop.enqueue(eoDriver, "button", %*{"label": "DOWN+UP", "action": "longPress"})
  loop.enqueue(eoDriver, "button", %*{"label": "AI", "action": "longPress"})
  discard loop.drain()
  doAssert loop.locked and renders == 1
  doAssert loop.lockScene == "lock-scene" and loop.lockIcons == liNever and not loop.lockMarksShown()
  doAssert loop.lockRule == 1, "the rule that locked it"
  doAssert loop.lockWakes == "DOWN+UP", "its keys, by their labels"
  doAssert loop.takeLockStale() and not loop.takeLockStale(), "the lock's picture is drawn once for it"
  # The scene's own asks draw nothing; one from outside draws the lock's again.
  loop.enqueue(eoScene, "render", %*{})
  discard loop.drain()
  doAssert renders == 1 and not loop.takeLockStale()
  loop.enqueue(eoHttpWrite, "render", %*{})
  discard loop.drain()
  doAssert renders == 2 and loop.takeLockStale()

  # The next runtime, after the sleep: locked as that rule says, no render.
  renders = 0
  let woke = newEventLoop(lockHost, config)
  woke.restoreLock(1)
  doAssert woke.locked and woke.lockScene == "lock-scene" and woke.lockIcons == liNever
  doAssert woke.lockKeys == %*[[0.26, 0], [0.38, 0]]
  doAssert renders == 0 and not woke.takeLockStale(), "the glass kept the lock's picture"
  doAssert told == @[true, true]
  # A key that does not unlock, at the frame or sent by hand from its console
  # as the wake check asks its plane: nothing asks for a picture.
  woke.enqueue(eoDriver, "button", %*{"label": "AI", "action": "press"})
  woke.enqueue(eoSystem, "button", %*{"label": "AI", "action": "longPress"})
  discard woke.drain()
  discard woke.tick()
  discard woke.drain()
  doAssert woke.locked and renders == 0 and not woke.takeLockStale(), "a key that does not unlock draws nothing"
  # A rule that locks no more (the map changed while it slept, or was not
  # kept): nothing at the frame would unlock it, so it wakes unlocked.
  let plain = newEventLoop(lockHost, config)
  plain.restoreLock(0)
  doAssert not plain.locked and told == @[true, true]
  plain.restoreLock(7)
  doAssert not plain.locked
  # Locked by no rule (the API, a scene): locked as plainly as a `screenLock`
  # without a payload locks.
  plain.restoreLock(-1)
  doAssert plain.locked and plain.lockRule == -1
  doAssert plain.lockScene == "" and plain.lockIcons == liNever and not plain.lockMarksShown(),
    "a lock that does not say where its keys are has no marks to show"
  doAssert plain.lockWakes == "", "no rule's keys: anything at the frame wakes it"
  # Locked over the API, with a payload of its own: by no rule, whatever rule
  # locked it last.
  loop.enqueue(eoEventMap, "screenLock", %*{})
  discard loop.drain()
  doAssert not loop.locked and loop.lockRule == -1 and loop.lockWakes == ""
  loop.enqueue(eoHttpWrite, "screenLock", %*{"icons": "never"})
  discard loop.drain()
  doAssert loop.locked and loop.lockRule == -1 and loop.lockIcons == liNever and loop.lockWakes == ""

  # Marks that come at a touch: anything at the frame wakes it, and they show
  # for a while after a key that does not unlock, then no longer.
  config.eventMap[1]["as"] = %*{"keys": [[0.26, 0], [0.38, 0]], "icons": "touch"}
  let touch = newEventLoop(lockHost, config)
  touch.restoreLock(1)
  doAssert touch.lockIcons == liTouch and touch.lockWakes == "", "a touch brings the marks: it wakes the frame too"
  doAssert not touch.lockMarksShown() and touch.lockHintLeft <= 0
  renders = 0
  touch.enqueue(eoDriver, "pointerDown", %*{"x": 10, "y": 10})
  discard touch.drain()
  doAssert renders == 1 and touch.lockMarksShown()
  doAssert not touch.takeLockStale(), "the marks alone: the lock's picture stays as it is"
  let left = touch.lockHintLeft
  doAssert left > 0 and left <= LockHintMs * 1_000_000
  # Their time counts from when the pass has them drawn: one that had the
  # whole picture to draw first (a frame woken from its sleep, a photo on a
  # big panel) ends long after the key, and marks whose time had run out by
  # then were never seen.
  let passEnd = getMonoTime() + initDuration(seconds = 11)
  doAssert not touch.lockMarksShown(passEnd), "by the key's own time they would be gone"
  doAssert touch.takeLockMarks(passEnd), "the pass draws them all the same"
  doAssert touch.lockHintLeft(passEnd) == LockHintMs * 1_000_000, "and they stay their four seconds from there"
  doAssert not touch.lockMarksShown(passEnd + initDuration(milliseconds = LockHintMs + 1))
  doAssert touch.lockHintLeft(passEnd + initDuration(milliseconds = LockHintMs + 1)) <= 0
  # The pass that takes them off starts no second time.
  doAssert not touch.takeLockMarks(passEnd + initDuration(milliseconds = LockHintMs + 1))
  # The touch that ended the sleep is no input by the time the runtime is up:
  # the host says so, and the marks come for it. Not where they always show,
  # or never.
  renders = 0
  let touched = newEventLoop(lockHost, config)
  touched.restoreLock(1, touched = true)
  doAssert renders == 1 and touched.lockMarksShown() and not touched.takeLockStale()
  config.eventMap[1]["as"] = %*{"keys": [[0.26, 0], [0.38, 0]], "icons": "never"}
  let never = newEventLoop(lockHost, config)
  never.restoreLock(1, touched = true)
  doAssert renders == 1 and not never.lockMarksShown()

  # The marks are drawn where the rule says its keys are. A rule an owner adds
  # says nothing of that: no marks whatever its `icons`, so no key or touch
  # asks for a pass to show them, and the frame wakes for its unlock keys alone.
  config.eventMap[1]["as"] = %*{"icons": "touch"}
  let bare = newEventLoop(lockHost, config)
  bare.restoreLock(1, touched = true)
  doAssert bare.locked and bare.lockIcons == liNever and bare.lockWakes == "DOWN+UP"
  renders = 0
  bare.enqueue(eoDriver, "pointerDown", %*{"x": 10, "y": 10})
  discard bare.drain()
  doAssert renders == 0 and not bare.lockMarksShown() and not bare.takeLockMarks()

  # What locked it is no key the map names by its label (a role, a swipe): any
  # key may be the one that unlocks, so all of them wake it.
  config.eventMap = %*[{"event": "button", "match": {"role": "menu", "action": "longPress"},
    "emit": "screenLock", "as": {}}]
  let byRole = newEventLoop(lockHost, config)
  byRole.restoreLock(0)
  doAssert byRole.locked and byRole.lockRule == 0 and byRole.lockWakes == ""

block a_secret_field_is_not_logged:
  # The host names the scenes' secret fields; the scene gets their values.
  var logged: seq[JsonNode]
  var heard: JsonNode
  let scene = FrameScene(id: SceneId("remote"), state: %*{})
  let loop = newEventLoop(EventHost(
    requestRender: proc () = discard,
    sceneFor: proc (target: Option[SceneId]): FrameScene = scene,
    runScene: proc (scene: FrameScene, event: string, payload: JsonNode) = heard = payload,
    log: proc (entry: JsonNode) = logged.add(entry),
    secretFields: proc (): seq[string] = @["apiKey"]), testConfig())
  loop.enqueue(eoHttpWrite, "setSceneState", %*{"state": {"apiKey": "k-123", "city": "Oslo"}})
  discard loop.drain()
  doAssert heard["state"]["apiKey"].getStr() == "k-123"
  doAssert logged.len == 1 and "k-123" notin $logged and logged[0]["payload"]["state"]["city"].getStr() == "Oslo"

echo "test_event_loop: ok"
