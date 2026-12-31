import std/[json, monotimes, options, os, sequtils, strutils, tables]
import ../channels
import ../events_gen
from ../events import settingsWindowId
import ../interpreter
import ../single_scene_host
import ../types
import ../js_runtime/app_runtime
import ../js_runtime/run_budget
import ../js_runtime/runtime as jsRuntime
import ../utils/http_client
import ../utils/memory
import pixie
import ../scene_listing
import ../frame_settings_hooks
from ../frame_page import heldLayout
from ../layout_choice import layoutListing
from ../ui/events import uiTarget, uiScreen
from ../ui/layout import ueChange, ueClick

# The ESP32 and the wasm preview hold one scene, built on first use. A battery
# ESP32 reads the button that woke it before its first render, so the press is
# the first use: it must build the scene and reach it, not be dropped because
# nothing is resident yet.

const fixturesPath = currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "docs" / "event-fixtures.json"
const switchCase = "a scene's own setCurrentScene switches scenes, on every host"

var scenes = newJArray()
for c in parseFile(fixturesPath)["dispatcher"]["cases"]:
  if c["name"].getStr() == switchCase:
    scenes = c["scenes"]
doAssert scenes.len == 2, "fixture case missing: " & switchCase
replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))

let config = FrameConfig(width: 4, height: 3, rotate: 0, scalingMode: "cover", debug: false, saveAssets: %*false)
var logger = Logger(frameConfig: config, enabled: true)
logger.log = proc(payload: JsonNode) = discard
logger.enable = proc() = logger.enabled = true
logger.disable = proc() = logger.enabled = false

var selected: seq[string]
let host = SingleSceneHost(frameConfig: config, logger: logger)
host.requestSelect = proc (sceneId: string): bool =
  selected.add(sceneId)
  true
host.start()
localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
  {.cast(gcsafe).}:
    host.queue(origin, event, payload, scene)

host.makeCurrent("fixtures/dispatcher/switchFrom".SceneId)
doAssert host.scene.isNil, "the scene is built by its first use, not by being made current"

# The wake press, as an ESP32 queues it: a `gpio` `down` with `wake: true` and
# its `up`, stamped when the button task saw them a second before the scene
# was up. Its up is the `button` `press` the scene's listener hears (no rule
# binds a double press of it: nothing waits). (The scene listens for presses
# only: nothing hears the edges themselves.)
let wokeAt = getMonoTime().ticks div 1_000_000 - 1000
discard host.send(eoDriver, "gpio", %*{"pin": 5, "label": "RIGHT", "level": 0, "wake": true, "atMs": wokeAt})
doAssert not host.scene.isNil, "an edge sent before the first render builds the scene"
discard host.send(eoDriver, "gpio", %*{"pin": 5, "label": "RIGHT", "level": 1, "atMs": wokeAt + 80})
discard host.tick()
doAssert selected == @["fixtures/dispatcher/switchTo"], "selected " & $selected

# What the scene's async code dispatches between renders (docs/async-js.md: a
# picture came, `frameos.dispatch("render")` in a promise's callback) is
# queued, and nothing sends while the firmware idles: the idle loop drains it
# after the pump, or it waited for the next tap (the SenseCAP, 2026-11-15).
discard host.takeRenderRequested()
host.queue(eoScene, "render", %*{})
doAssert not host.tick(), "no time-based input: the tick alone delivers nothing"
doAssert not host.takeRenderRequested(), "still queued"
doAssert host.drainQueued(), "the idle loop's drain delivers it"
doAssert host.takeRenderRequested(), "and the render it asked for is wanted"
doAssert not host.drainQueued(), "nothing left"

# A switch sent before the first render (the backend's set_current_scene,
# queued for the wake) must not build the scene it is leaving: the dispatcher
# serves a switch without one, and building it is seconds of work for a scene
# nobody sees.
let fresh = SingleSceneHost(frameConfig: config, logger: logger)
var freshSelected: seq[string]
fresh.requestSelect = proc (sceneId: string): bool =
  freshSelected.add(sceneId)
  true
fresh.start()
fresh.makeCurrent("fixtures/dispatcher/switchFrom".SceneId)
doAssert fresh.send(eoCloud, "setCurrentScene", %*{"sceneId": "fixtures/dispatcher/switchTo"})
doAssert fresh.scene.isNil, "the scene being left was not built for the switch"
doAssert freshSelected == @["fixtures/dispatcher/switchTo"], "selected " & $freshSelected

# A switch to a scene still on flash (an ESP32 holds the one that shows): its
# secret fields are not known yet, so the log says none of the values.
block:
  proc keyed(id: string): string =
    $(%*[{"id": id, "name": id, "settings": {"execution": "interpreted"}, "nodes": [], "edges": [], "apps": {},
      "fields": [{"name": "city", "type": "string", "access": "public", "value": ""},
        {"name": "apiKey", "type": "string", "access": "public", "secret": true, "value": ""}]}])
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs(keyed("tests/held"))))
  var said: seq[JsonNode]
  let flashHost = SingleSceneHost(frameConfig: config, logger: logger)
  flashHost.requestSelect = proc (sceneId: string): bool = true
  flashHost.logEntry = proc (entry: JsonNode) = said.add(entry)
  flashHost.start()
  flashHost.makeCurrent("tests/held".SceneId)
  proc stateSaid(event: string, payload: JsonNode): JsonNode =
    said.setLen(0)
    discard flashHost.send(eoCloud, event, payload)
    for entry in said:
      if entry{"event"}.getStr() == "event:" & event:
        return entry["payload"]["state"]
  let state = %*{"city": "Oslo", "apiKey": "k-123"}
  let known = %*{"city": "Oslo", "apiKey": "[redacted]"}
  let unknown = %*{"city": "[redacted]", "apiKey": "[redacted]"}
  doAssert stateSaid("setCurrentScene", %*{"sceneId": "tests/held", "state": state}) == known
  doAssert stateSaid("setSceneState", %*{"state": state}) == known
  doAssert stateSaid("setCurrentScene", %*{"sceneId": "tests/onFlash", "state": state}) == unknown
  doAssert stateSaid("setCurrentScene", %*{"direction": "next", "state": state}) == unknown
  # Picked, and not read off flash yet: the scene that shows is not held.
  flashHost.makeCurrent("tests/onFlash".SceneId, drop = false)
  doAssert stateSaid("setSceneState", %*{"state": state}) == unknown
  flashHost.dropScene()
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))
  echo "secrets of a scene on flash ok"

# ------------------------------------------- after an out-of-memory abort
#
# When PSRAM runs out, the ESP32's allocator longjmps out of whatever it was
# serving (frameos_nim_glue.c) and every `finally` on the way is skipped.
# Before recoverAbortedRun the frame then kept the aborted render's wall-clock
# deadline armed, so every later JS call failed with "render exceeded its
# 90000ms wall-clock deadline"; it also stopped delivering events and kept the
# JS interpreter the abort jumped out of. These abort the same way, from inside
# a JS app's httpRequest and from inside a code node, and check what runs next.

{.emit: """
#include <setjmp.h>
static jmp_buf fos_test_abort_jmp;
static int fos_test_abort_armed = 0;
/* The glue's guard: setjmp here, the call through `body`. 1 = it aborted. */
static int fos_test_guarded(void (*body)(void)) {
  if (setjmp(fos_test_abort_jmp) == 0) {
    fos_test_abort_armed = 1;
    body();
    fos_test_abort_armed = 0;
    return 0;
  }
  fos_test_abort_armed = 0;
  return 1;
}
/* fos_nim_fatal_oom's jump, minus the failed allocation. */
static void fos_test_abort(void) {
  if (fos_test_abort_armed) { fos_test_abort_armed = 0; longjmp(fos_test_abort_jmp, 1); }
}
""".}
proc cGuarded(body: proc () {.cdecl.}): cint {.importc: "fos_test_guarded", nodecl.}
proc abortHere() {.importc: "fos_test_abort", nodecl.}

proc guarded(body: proc () {.cdecl.}): cint =
  # The jump skips Nim's own frame bookkeeping too. A release build keeps none
  # (the firmware); a test built with stack traces would walk the dead frames
  # on its next exception.
  let frames = getFrameState()
  result = cGuarded(body)
  setFrameState(frames)

const abortSceneId = "tests/single-scene-host/oom-abort"
let abortScene = %*{
  "id": abortSceneId,
  "name": "oom abort",
  "settings": {"execution": "interpreted", "refreshInterval": 300},
  "fields": [],
  "nodes": [
    {"id": "render", "type": "event", "data": {"keyword": "render"}},
    {"id": "probe", "type": "app", "data": {"keyword": "probe", "config": {}}},
    {"id": "press", "type": "event", "data": {"keyword": "button"}},
    {"id": "code", "type": "code", "data": {"codeArgs": [], "codeOutputs": [],
      "codeJS": "(console.log('code ran'), 1)"}}
  ],
  "edges": [
    {"id": "x1", "source": "render", "sourceHandle": "next", "target": "probe", "targetHandle": "prev"},
    {"id": "x2", "source": "press", "sourceHandle": "next", "target": "code", "targetHandle": "prev"}
  ],
  "apps": {"probe": {"name": "Probe", "category": "logic", "sources": {
    "app.ts": "export function run() { frameos.log('fetched ' + frameos.httpRequest('https://probe.invalid/').status) }",
    "config.json": $(%*{"name": "Probe", "category": "logic"})
  }}}
}
scenes.add(abortScene)

# Where a JS app's values live (docs/js-apps-and-code-nodes.md): on an ESP32,
# and in the editor's preview while it runs as one, module variables last one
# render, init() runs on every render, and `frameos.remember` carries over.
# The preview of anything else keeps the interpreter, as a Pi does.
const valuesSceneId = "tests/single-scene-host/values"
scenes.add(%*{
  "id": valuesSceneId,
  "name": "values",
  "settings": {"execution": "interpreted", "refreshInterval": 300},
  "fields": [],
  "nodes": [
    {"id": "render", "type": "event", "data": {"keyword": "render"}},
    {"id": "counter", "type": "app", "data": {"keyword": "counter", "config": {}}}
  ],
  "edges": [
    {"id": "v1", "source": "render", "sourceHandle": "next", "target": "counter", "targetHandle": "prev"}
  ],
  "apps": {"counter": {"name": "Counter", "category": "logic", "sources": {
    "app.ts": "let renders = 0\nlet inits = 0\nexport function init() { inits++ }\n" &
      "export function run() { renders++; const kept = (frameos.recall('kept') ?? 0) + 1; " &
      "frameos.remember('kept', kept); frameos.log(`module ${renders} init ${inits} kept ${kept}`) }",
    "config.json": $(%*{"name": "Counter", "category": "logic"})
  }}}
})
# A scene that says which gesture it heard.
const tapSceneId = "tests/single-scene-host/tap"
scenes.add(%*{
  "id": tapSceneId,
  "name": "tap",
  "settings": {"execution": "interpreted", "refreshInterval": 300},
  "fields": [],
  "nodes": [
    {"id": "render", "type": "event", "data": {"keyword": "render"}},
    {"id": "tap", "type": "event", "data": {"keyword": "tap"}},
    {"id": "long", "type": "event", "data": {"keyword": "longPress"}},
    {"id": "sayTap", "type": "code", "data": {"codeArgs": [], "codeOutputs": [],
      "codeJS": "(console.log('heard tap'), 1)"}},
    {"id": "sayLong", "type": "code", "data": {"codeArgs": [], "codeOutputs": [],
      "codeJS": "(console.log('heard longPress'), 1)"}}
  ],
  "edges": [
    {"id": "t1", "source": "tap", "sourceHandle": "next", "target": "sayTap", "targetHandle": "prev"},
    {"id": "t2", "source": "long", "sourceHandle": "next", "target": "sayLong", "targetHandle": "prev"}
  ]
})
replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))

var abortIn = ""          # "http" or "code": where the next run jumps out
var logLines: seq[string]
var abortLogger = Logger(frameConfig: config, enabled: true)
abortLogger.log = proc(payload: JsonNode) =
  let line = $payload
  logLines.add(line)
  if abortIn == "code" and "code ran" in line:
    abortHere()
abortLogger.enable = proc() = abortLogger.enabled = true
abortLogger.disable = proc() = abortLogger.enabled = false
jsHttpRequestHook = proc(url, httpMethod, body: string,
    headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  if abortIn == "http":
    abortHere()
  (200, "")

let abortHost = SingleSceneHost(frameConfig: config, logger: abortLogger)
abortHost.requestSelect = proc (sceneId: string): bool = true
abortHost.start()
abortHost.makeCurrent(abortSceneId.SceneId)

proc renderOnce() {.cdecl.} =
  try:
    discard abortHost.ensureScene()
    discard abortHost.renderScene(ExecutionContext(scene: abortHost.scene, event: "render",
      payload: %*{}, loopIndex: 0, loopKey: "."))
  except CatchableError as e:
    doAssert false, "render raised: " & e.msg

proc pressOnce() {.cdecl.} =
  # A press as said (no line, nothing to time): delivered at once, so the
  # scene's handler runs inside this send.
  discard abortHost.send(eoDriver, "button", %*{"pin": 5, "label": "RIGHT", "action": "press"})

proc count(needle: string): int =
  for line in logLines:
    if needle in line:
      inc result

# Inside a JS app's httpRequest: the incident on the E1002 (2026-10-13), a
# 1.2 MB response body that did not fit.
abortIn = "http"
doAssert guarded(renderOnce) == 1, "the render jumped out"
doAssert renderDeadlineArmedNow(), "the jump left the aborted render's deadline armed"
let fromApp = abortHost.recoverAbortedRun()
doAssert not renderDeadlineArmedNow()
doAssert dispatchBudgetTotalNow() == 0
# The app was mid-call in the scene's context, as was the scene's own
# program, which ran the app: the one interpreter they share goes.
doAssert fromApp.jsDropped == 1, "the scene's interpreter, its app's too, was mid-call: " & $fromApp
doAssert fromApp.jsBytes > 0
abortIn = ""
logLines.setLen(0)
doAssert guarded(renderOnce) == 0
doAssert count("fetched 200") == 1, "the app runs again, on a new interpreter: " & $logLines
doAssert count("deadline") == 0, $logLines

# Inside a code node, from an event: the dispatcher was draining and the
# scene's program was running. (It holds no lock while it runs, so none is
# left taken.)
abortIn = "code"
doAssert guarded(pressOnce) == 1, "the event jumped out"
let fromCode = abortHost.recoverAbortedRun()
doAssert sceneJsLockFreeForTest(), "or the next code node waits for it forever"
doAssert fromCode.jsDropped == 1, "the scene's interpreter was mid-call: " & $fromCode
abortIn = ""
logLines.setLen(0)
doAssert guarded(pressOnce) == 0
doAssert count("code ran") == 1, "the next press reaches the scene: " & $logLines
doAssert guarded(renderOnce) == 0
doAssert count("fetched 200") == 1, $logLines
doAssert count("deadline") == 0, $logLines
jsHttpRequestHook = nil

proc renderValuesThrice(keep = false) =
  let valuesHost = SingleSceneHost(frameConfig: config, logger: abortLogger)
  valuesHost.keepJsRuntimes = keep
  valuesHost.requestSelect = proc (sceneId: string): bool = true
  valuesHost.start()
  valuesHost.makeCurrent(valuesSceneId.SceneId)
  logLines.setLen(0)
  for _ in 1..3:
    discard valuesHost.ensureScene()
    discard valuesHost.renderScene(ExecutionContext(scene: valuesHost.scene, event: "render",
      payload: %*{}, loopIndex: 0, loopKey: "."))
  valuesHost.dropScene()

setSimulatedEmbedded(true)
renderValuesThrice()
for kept in 1..3:
  doAssert count("module 1 init 1 kept " & $kept) == 1,
    "as an ESP32: a fresh module and init() per render, remember carries over: " & $logLines

# An ESP32 that stays awake, and the preview running as one (wasm_main
# `frameos_wasm_set_embedded`): the interpreter stays while there is room, so
# an interactive scene's module state and handlers outlive a render.
renderValuesThrice(keep = true)
for n in 1..3:
  doAssert count("module " & $n & " init 1 kept " & $n) == 1,
    "as an awake ESP32: one module and one init() while there is room: " & $logLines

setSimulatedEmbedded(false)
renderValuesThrice()
for n in 1..3:
  doAssert count("module " & $n & " init 1 kept " & $n) == 1,
    "as a Pi: one module and one init() for the scene's life: " & $logLines

# A finger that went down before a render and lifted during it. On an ESP32
# the release waits in the touch queue until the render is over, stamped with
# when the glass reported it (`atMs`). The render must not tick the pointer to
# now first: a render that ended more than `longPressMs` after the press made
# it a `longPress`, and the release that followed no tap (the SenseCAP
# Indicator's weather panel, whose first press renders take 800 ms).
let tapHost = SingleSceneHost(frameConfig: config, logger: abortLogger)
tapHost.requestSelect = proc (sceneId: string): bool = true
tapHost.start()
tapHost.makeCurrent(tapSceneId.SceneId)
logLines.setLen(0)
let pressedAt = getMonoTime().ticks div 1_000_000 - 1200
discard tapHost.send(eoDriver, "pointerDown", %*{"x": 100, "y": 100, "pointerId": 1,
  "pointerType": "touch", "button": 0, "buttons": 1, "atMs": pressedAt})
discard tapHost.renderScene(ExecutionContext(scene: tapHost.scene, event: "render",
  payload: %*{}, loopIndex: 0, loopKey: "."))
doAssert count("heard longPress") == 0, "the render made the held finger a long press: " & $logLines
discard tapHost.send(eoDriver, "pointerUp", %*{"x": 100, "y": 100, "pointerId": 1,
  "pointerType": "touch", "button": 0, "buttons": 0, "atMs": pressedAt + 100})
doAssert count("heard tap") == 1, "a 100 ms press is a tap: " & $logLines
# Held on through it, the finger is a long press at the platform's next tick.
logLines.setLen(0)
discard tapHost.send(eoDriver, "pointerDown", %*{"x": 100, "y": 100, "pointerId": 1,
  "pointerType": "touch", "button": 0, "buttons": 1, "atMs": getMonoTime().ticks div 1_000_000 - 1200})
discard tapHost.renderScene(ExecutionContext(scene: tapHost.scene, event: "render",
  payload: %*{}, loopIndex: 0, loopKey: "."))
doAssert tapHost.tick(), "the tick makes the long press"
doAssert count("heard longPress") == 1, $logLines
tapHost.dropScene()

# The scene switcher (docs/scene-switcher.md) on a one-scene host: built by
# the host like any scene but from its own export, with nothing to parse,
# told which scene it was opened from, and the tile tapped is the next scene.
block scene_switcher_on_one_scene:
  let switcherConfig = FrameConfig(width: 320, height: 240, rotate: 0, scalingMode: "cover",
    device: "embedded", debug: false, saveAssets: %*false)
  let order = @["fixtures/dispatcher/switchFrom".SceneId, "fixtures/dispatcher/switchTo".SceneId]
  let switchHost = SingleSceneHost(frameConfig: switcherConfig, logger: logger)
  var picked: seq[string]
  switchHost.requestSelect = proc (sceneId: string): bool =
    picked.add(sceneId)
    switchHost.makeCurrent(SceneId(sceneId)) # the preview's way: at once
    true
  switchHost.sceneOrder = proc (): seq[SceneId] = order
  switchHost.start()
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "fixtures/dispatcher/switchFrom", name: "From"),
      SwitcherEntry(id: "fixtures/dispatcher/switchTo", name: "To")]
  localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
    {.cast(gcsafe).}:
      switchHost.queue(origin, event, payload, scene)
  switchHost.makeCurrent(order[0])
  doAssert switchHost.ensureScene()
  doAssert switchHost.send(eoEventMap, "sceneSwitcher", %*{})
  doAssert picked == @[SceneSwitcherId], $picked
  doAssert switchHost.ensureScene() and switchHost.scene.id.string == SceneSwitcherId
  doAssert switchHost.scene.state{"from"}.getStr() == order[0].string
  doAssert switchHost.sceneName == "Scene switcher"
  let canvas = newImageGray8(320, 240) # an ESP32 e-paper's luma canvas
  let drawn = switchHost.renderScene(ExecutionContext(scene: switchHost.scene, event: "render",
    payload: %*{}, image: canvas, hasImage: true, loopIndex: 0, loopKey: "."))
  doAssert not drawn.isNil and not canvas.isOneColor, "the switcher drew into the luma canvas"
  let sixteen = newImageGray4(320, 240) # the E1003's
  let drawnInFour = switchHost.renderScene(ExecutionContext(scene: switchHost.scene, event: "render",
    payload: %*{}, image: sixteen, hasImage: true, loopIndex: 0, loopKey: "."))
  doAssert not drawnInFour.isNil
  doAssert not sixteen.isOneColor, "the switcher drew nothing into the 4-bit canvas"
  # A key with the role `next`, then OK: the scene after the one it came from.
  doAssert switchHost.send(eoHttpWrite, "button", %*{"label": "RIGHT", "role": "next", "action": "press"})
  doAssert switchHost.scene.state{"highlight"}.getStr() == order[1].string
  doAssert switchHost.send(eoHttpWrite, "button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert picked == @[SceneSwitcherId, order[1].string], $picked
  # Back on the switcher, a tap on the first tile picks it, through the
  # input state's gestures, as a finger on an ESP32's glass does.
  doAssert switchHost.send(eoEventMap, "sceneSwitcher", %*{})
  doAssert switchHost.ensureScene() and switchHost.scene.state{"from"}.getStr() == order[1].string
  discard switchHost.renderScene(ExecutionContext(scene: switchHost.scene, event: "render",
    payload: %*{}, image: newImage565(320, 240), hasImage: true, loopIndex: 0, loopKey: "."))
  var first: (float32, float32) = (-1, -1)
  for r in uiTarget(SceneSwitcherId, mapSourceNodeId("app").int, create = false).regions:
    if r.handlers[ueClick] > 0 and r.field == 0 and r.y > 26 and r.w > r.h: # under the header, a tile
      first = (r.x + r.w / 2, r.y + r.h / 2)
      break
  doAssert first[0] >= 0, "the first tile takes a tap"
  let wireX = int(first[0]) * 32767 div 320
  let wireY = int(first[1]) * 32767 div 240
  let at = getMonoTime().ticks div 1_000_000
  discard switchHost.send(eoDriver, "pointerDown", %*{"x": wireX, "y": wireY, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 1, "atMs": at - 120})
  discard switchHost.send(eoDriver, "pointerUp", %*{"x": wireX, "y": wireY, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 0, "atMs": at - 60})
  doAssert picked[^1] == order[0].string, "the tap picked " & $picked
  # Its state is nobody's file: the switcher is never the scene a boot comes back to.
  doAssert switchHost.scene.isNil or switchHost.sceneId.get() == order[0]
  # Pulled down over the list (the standard's swipe, `{page: "frame"}`): the
  # frame page in its place, with the settings of the scene the list was
  # opened over, for its "Current scene" row (docs/scene-settings.md).
  doAssert switchHost.ensureScene()
  doAssert switchHost.send(eoEventMap, "sceneSwitcher", %*{})
  doAssert switchHost.ensureScene() and switchHost.scene.id.string == SceneSwitcherId
  doAssert switchHost.send(eoEventMap, "sceneSettings", %*{"page": "frame"})
  doAssert switchHost.ensureScene() and switchHost.scene.id.string == SceneSettingsId
  doAssert switchHost.scene.state{"opened"}.getStr() == "frame", $switchHost.scene.state
  doAssert switchHost.scene.state{"from"}.getStr() == order[0].string, $switchHost.scene.state
  doAssert switchHost.scene.state{"fields"}.kind == JArray, $switchHost.scene.state
  switchHost.dropScene()
  sceneSwitcherListing = nil

# An ESP32 given no scene yet opens the settings from its status screen (the
# Wi-Fi is set there, docs/scene-settings.md "The frame tab"); closing them
# goes back to no scene, the status screen, and asks the firmware for nothing.
block scene_settings_with_no_scene:
  let noneConfig = FrameConfig(width: 320, height: 240, rotate: 0, scalingMode: "cover",
    device: "embedded", debug: false, saveAssets: %*false)
  let noneHost = SingleSceneHost(frameConfig: noneConfig, logger: logger)
  var picked: seq[string]
  noneHost.requestSelect = proc (sceneId: string): bool =
    picked.add(sceneId)
    noneHost.makeCurrent(SceneId(sceneId))
    true
  noneHost.sceneOrder = proc (): seq[SceneId] = @[]
  noneHost.start()
  localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
    {.cast(gcsafe).}:
      noneHost.queue(origin, event, payload, scene)
  doAssert noneHost.sceneId.isNone and not noneHost.ensureScene()
  doAssert noneHost.send(eoEventMap, "sceneSettings", %*{})
  doAssert picked == @[SceneSettingsId], $picked
  doAssert noneHost.ensureScene() and noneHost.scene.state{"from"}.getStr() == ""
  doAssert noneHost.send(eoEventMap, "sceneSettings", %*{})
  doAssert picked == @[SceneSettingsId], "the way back is the host's own: " & $picked
  doAssert noneHost.sceneId.isNone and noneHost.scene.isNil and noneHost.renderRequested
  # Not a way out of a scene: an empty id for one that is not built in is refused.
  noneHost.makeCurrent(SceneId("fixtures/dispatcher/switchFrom"))
  doAssert not noneHost.send(eoScene, "setCurrentScene", %*{"sceneId": ""})
  doAssert noneHost.sceneId.get().string == "fixtures/dispatcher/switchFrom"
  noneHost.dropScene()
  localEventSink = nil

# A control plane rendering for a frame (the wasm runtime, a fresh process per
# pull, docs/server-rendering.md) opens the switcher a key opened again where
# it left it: the switch replayed with what it was opened from, then the
# highlight put back over what opening it set.
block switcher_opened_again_as_it_was_left:
  let againConfig = FrameConfig(width: 320, height: 240, rotate: 0, scalingMode: "cover",
    device: "embedded", debug: false, saveAssets: %*false)
  let order = @["fixtures/dispatcher/switchFrom".SceneId, "fixtures/dispatcher/switchTo".SceneId]
  let againHost = SingleSceneHost(frameConfig: againConfig, logger: logger)
  againHost.requestSelect = proc (sceneId: string): bool =
    againHost.makeCurrent(SceneId(sceneId))
    true
  againHost.sceneOrder = proc (): seq[SceneId] = order
  againHost.start()
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "fixtures/dispatcher/switchFrom", name: "From"),
      SwitcherEntry(id: "fixtures/dispatcher/switchTo", name: "To")]
  localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
    {.cast(gcsafe).}:
      againHost.queue(origin, event, payload, scene)
  let kept = %*{"from": order[0].string, "highlight": order[1].string, "page": 0}
  doAssert not againHost.reopenBuiltIn(kept), "no scene is current"
  againHost.makeCurrent(order[0])
  doAssert not againHost.reopenBuiltIn(kept), "not a built-in scene"
  againHost.makeCurrent(SceneId(SceneSwitcherId))
  doAssert not againHost.reopenBuiltIn(%*[]), "a state that is not an object"
  doAssert againHost.reopenBuiltIn(kept)
  doAssert againHost.scene.id.string == SceneSwitcherId
  doAssert againHost.scene.state{"from"}.getStr() == order[0].string
  doAssert againHost.scene.state{"highlight"}.getStr() == order[1].string, $againHost.scene.state
  doAssert not againHost.reopenBuiltIn(kept), "resident already"
  # OK picks the tile it left highlighted.
  doAssert againHost.send(eoHttpWrite, "button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert againHost.sceneId.get() == order[1]
  againHost.dropScene()
  sceneSwitcherListing = nil
  localEventSink = nil
echo "ok"

# ------------------------------------------- the scene a switcher covers
#
# Opening the scene switcher over a scene keeps that scene (while there is
# room), and the way back makes the same instance current again: no second
# init, no rebuild from its JSON. The way to somewhere else lets it go.
block:
  let coverHost = SingleSceneHost(frameConfig: config, logger: logger)
  coverHost.requestSelect = proc (sceneId: string): bool = true
  coverHost.start()
  let fromId = "fixtures/dispatcher/switchFrom".SceneId
  coverHost.makeCurrent(fromId)
  doAssert coverHost.ensureScene()
  let first = coverHost.scene
  coverHost.makeCurrent("system/sceneSwitcher".SceneId)
  doAssert coverHost.ensureScene()
  doAssert coverHost.scene != first, "the switcher is resident while it shows"
  coverHost.makeCurrent(fromId)
  doAssert coverHost.ensureScene()
  doAssert coverHost.scene == first, "back to the covered scene: the same instance"
  # Covered again, and the way back leads elsewhere: the covered one goes.
  coverHost.makeCurrent("system/sceneSwitcher".SceneId)
  doAssert coverHost.ensureScene()
  coverHost.makeCurrent("fixtures/dispatcher/switchTo".SceneId)
  doAssert coverHost.ensureScene()
  doAssert coverHost.scene != first
  coverHost.makeCurrent(fromId)
  doAssert coverHost.ensureScene()
  doAssert coverHost.scene != first, "switchTo was shown in between: switchFrom is built again"
  # On an ESP32 the switch waits for the scene to be read from flash, and the
  # scene left behind must not outlive the switch: its teardown, later, took the
  # layout's taps with it.
  coverHost.makeCurrent("system/sceneSwitcher".SceneId)
  doAssert coverHost.ensureScene()
  doAssert not coverHost.covered.isNil
  coverHost.makeCurrent("fixtures/dispatcher/switchTo".SceneId, drop = false)
  doAssert coverHost.covered.isNil, "the way back led elsewhere"
  echo "covered scene ok"

# ------------------------------------------- a covered scene replaced
#
# A scene changed while the switcher or the settings cover it (a push, a store
# install, the Code editor's save, an ESP32's `usb_api scene-put`) comes back
# as the frame holds it now, never as the instance from before: the CrowPanel
# 1.46" rotary kept running 2048's old onEvent after a put made under its
# switcher, until a restart (the hardware bench, 2026-11-26).
block:
  proc painted(color: string): string =
    $(%*[{"id": "tests/replaced", "name": "Replaced", "settings": {"execution": "interpreted",
      "refreshInterval": 300, "backgroundColor": "#000000"}, "fields": [], "apps": {},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
        {"id": "2", "type": "app", "data": {"keyword": "render/color", "config": {"color": color}}}],
      "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"}]}])
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs(painted("#ff0000"))))
  let replaceHost = SingleSceneHost(frameConfig: config, logger: logger)
  replaceHost.requestSelect = proc (sceneId: string): bool = true
  replaceHost.start()
  let replacedId = "tests/replaced".SceneId
  proc shownRed(): bool =
    doAssert replaceHost.ensureScene()
    let image = replaceHost.renderScene(ExecutionContext(scene: replaceHost.scene, event: "render",
      payload: %*{}, image: newImage(4, 3), hasImage: true, loopIndex: 0, loopKey: "."))
    image[0, 0].r > 128 and image[0, 0].b < 128
  replaceHost.makeCurrent(replacedId)
  doAssert shownRed()
  let before = replaceHost.scene
  replaceHost.makeCurrent("system/sceneSwitcher".SceneId)
  doAssert replaceHost.ensureScene()
  doAssert replaceHost.covered == before
  # What an ESP32's loadScene does with the scene read off flash again.
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs(painted("#0000ff"))),
    newSet = false)
  replaceHost.makeCurrent(replacedId)
  doAssert not shownRed(), "the scene as it is now, not the covered instance's old graph"
  doAssert replaceHost.scene != before, "a new instance"
  doAssert replaceHost.covered.isNil
  # Unchanged, the way back is still the same instance.
  let after = replaceHost.scene
  replaceHost.makeCurrent("system/sceneSwitcher".SceneId)
  doAssert replaceHost.ensureScene()
  replaceHost.makeCurrent(replacedId)
  doAssert replaceHost.ensureScene() and replaceHost.scene == after
  replaceHost.dropScene()
  echo "covered scene replaced ok"

# ------------------------------------------- the layout kept between scenes
#
# The host holds one scene, so a switch dropped the layout the old scene wore
# and the next scene read, parsed and started it again: 1.2 s of every switch
# on a reTerminal E1003 (2026-11-10). The layout the dropped scene wore is kept
# for the next scene that wears it; new scenes from the plane let it go.
block:
  let layoutJsx = "export function get(app) { return <div className=\"flex flex-col w-full h-full bg-[#008080]\"><yield /><div className=\"h-[8px] bg-[#c0c0c0]\" /></div> }"
  proc jsxLayout(): JsonNode =
    %*{"id": "tests/keptLayout", "name": "Kept layout", "settings": {"execution": "interpreted",
      "refreshInterval": 60, "backgroundColor": "#000000", "isLayout": true}, "fields": [],
      "apps": {"ui": {"name": "ui", "category": "data", "version": "1.0.0", "fields": [],
        "output": [{"name": "image", "type": "image"}],
        "sources": {"app.tsx": layoutJsx, "config.json": "{\"name\": \"ui\", \"output\": [{\"name\": \"image\", \"type\": \"image\"}], \"fields\": []}"}}},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
        {"id": "2", "type": "app", "data": {"keyword": "ui", "config": {}}},
        {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
      "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
        {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}
  proc wearing(id, color: string): JsonNode =
    %*{"id": id, "name": id, "settings": {"execution": "interpreted", "refreshInterval": 300,
      "backgroundColor": "#000000"}, "fields": [], "apps": {},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
        {"id": "2", "type": "app", "data": {"keyword": "render/color", "config": {"color": color}}}],
      "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"}],
      "layout": {"sceneId": "tests/keptLayout", "state": {}}}
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs(
    $(%*[jsxLayout(), wearing("tests/wearsA", "#ff0000"), wearing("tests/wearsB", "#0000ff")]))))
  let keepHost = SingleSceneHost(frameConfig: FrameConfig(width: 40, height: 40, rotate: 0,
    scalingMode: "cover", debug: false, saveAssets: %*false), logger: logger)
  keepHost.requestSelect = proc (sceneId: string): bool = true
  keepHost.start()
  proc show(id: string): FrameScene =
    keepHost.makeCurrent(id.SceneId)
    doAssert keepHost.ensureScene()
    discard keepHost.renderScene(ExecutionContext(scene: keepHost.scene, event: "render",
      payload: %*{}, image: newImage(40, 40), hasImage: true, loopIndex: 0, loopKey: "."))
    doAssert not keepHost.scene.wornLayout.isNil, id & " wears the layout"
    keepHost.scene.wornLayout
  let first = show("tests/wearsA")
  let second = show("tests/wearsB")
  doAssert second == first, "the next scene wearing the layout gets the same instance"
  doAssert show("tests/wearsA") == first, "and back again"
  # New scenes from the plane may hold a changed layout: it is made afresh.
  keepHost.dropScene()
  dropParkedLayout()
  doAssert show("tests/wearsB") != first, "after the scenes were replaced, a new instance"
  echo "kept layout ok"

  # The layout changed on flash and the scene wearing it did not (one scene
  # put on the frame): the scene stays, and its next pass wears the new one.
  # It wore the old one, and handed it on at every switch, until the frame
  # restarted (the reTerminal Sticky, 2026-12-23).
  let old = show("tests/wearsA")
  let stays = keepHost.scene
  let held = getInterpretedScenes()["tests/keptLayout".SceneId]
  discard keepHost.takeRenderRequested()
  keepHost.layoutChanged("tests/other")
  doAssert keepHost.scene.wornLayout == old and not keepHost.takeRenderRequested(), "another layout's change"
  keepHost.layoutChanged("tests/keptLayout")
  doAssert keepHost.takeRenderRequested(), "the new one is to be shown"
  doAssert not getInterpretedScenes().hasKey("tests/keptLayout".SceneId), "read off flash again"
  sceneLoader = proc (sceneId: SceneId): bool {.nimcall.} =
    var changed = parseInterpretedSceneInputs("""[{"id": "tests/keptLayout", "name": "New", "nodes": [], "edges": [],
      "settings": {"execution": "interpreted", "isLayout": true}, "fields": [{"name": "lineAt", "type": "string",
      "label": "Where", "value": "bottom", "access": "public"}]}]""")
    addInterpretedSceneToCache(changed[0])
    true
  discard keepHost.renderScene(ExecutionContext(scene: keepHost.scene, event: "render",
    payload: %*{}, image: newImage(40, 40), hasImage: true, loopIndex: 0, loopKey: "."))
  let updated = keepHost.scene.wornLayout
  doAssert keepHost.scene == stays and not updated.isNil and updated != old
  doAssert updated.state{"lineAt"}.getStr() == "bottom", "the new one's fields"
  doAssert show("tests/wearsB") == updated, "and the next scene wears it too"
  # Parked between two scenes, it goes as well.
  keepHost.dropScene()
  keepHost.layoutChanged("tests/keptLayout")
  doAssert show("tests/wearsA") != updated
  sceneLoader = nil
  var restored = getInterpretedScenes()
  restored["tests/keptLayout".SceneId] = held
  replaceInterpretedScenesCache(restored)
  echo "a layout changed under its scene ok"

  # The switcher opened over a scene wears that scene's layout: the same
  # instance, lent and given back, never a second one started beside it
  # (1.6-2.5 s of each switcher open on a reTerminal Sticky, read off flash
  # again, 2026-11-26).
  keepHost.dropScene()
  dropParkedLayout()
  keepHost.requestSelect = proc (sceneId: string): bool =
    keepHost.makeCurrent(sceneId.SceneId)
    true
  keepHost.sceneOrder = proc (): seq[SceneId] = @["tests/wearsA".SceneId, "tests/wearsB".SceneId]
  proc renderNow() =
    discard keepHost.renderScene(ExecutionContext(scene: keepHost.scene, event: "render",
      payload: %*{}, image: newImage(40, 40), hasImage: true, loopIndex: 0, loopKey: "."))
  let worn = show("tests/wearsA")
  let covered = keepHost.scene
  doAssert keepHost.send(eoHttpAdmin, "sceneSwitcher", %*{})
  doAssert keepHost.ensureScene() and keepHost.scene.id.string == SceneSwitcherId
  doAssert keepHost.covered == covered, "the scene stays under the switcher"
  renderNow()
  doAssert keepHost.scene.wornLayout == worn, "the switcher wears the covered scene's layout instance"
  doAssert covered.wornLayout.isNil, "lent, not shared"
  keepHost.makeCurrent("tests/wearsA".SceneId)
  doAssert keepHost.ensureScene() and keepHost.scene == covered, "back to the covered scene"
  renderNow()
  doAssert keepHost.scene.wornLayout == worn, "and its layout back with it"
  keepHost.dropScene()
  dropParkedLayout()
  keepHost.requestSelect = proc (sceneId: string): bool = true
  keepHost.sceneOrder = nil
  echo "the switcher borrows the layout ok"

# ------------------------------------------------------ windows (the browser)
#
# A windowed host (the browser's, wasm_main `frameos_wasm_set_windowed`) runs
# a frame's scenes side by side, as a Pi does (docs/scene-layouts.md
# "Windows"): a scene the frame leaves stays, for a layout's window, and is the
# same one when it comes forward; a built-in scene left for another window
# stays open as it was.
block windowed_host_keeps_what_it_leaves:
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))
  let fromId = "fixtures/dispatcher/switchFrom".SceneId
  let toId = "fixtures/dispatcher/switchTo".SceneId
  let w = SingleSceneHost(frameConfig: config, logger: logger)
  w.requestSelect = proc (sceneId: string): bool =
    w.makeCurrent(sceneId.SceneId)
    true
  w.sceneOrder = proc (): seq[SceneId] = @[fromId, toId]
  w.start()
  w.setWindowed(true)
  w.makeCurrent(fromId)
  doAssert w.ensureScene()
  let first = w.scene
  doAssert w.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": toId.string})
  doAssert w.ensureScene() and w.scene.id == toId
  doAssert w.windows.getOrDefault(fromId) == first
  doAssert hostSceneFor(fromId) == first, "a window shows the scene itself"
  doAssert w.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": fromId.string})
  doAssert w.ensureScene() and w.scene == first, "the same one comes forward"
  # The settings, left for another window: open there, as they were. Each
  # scene's are an instance of their own (event_loop.settingsWindows).
  doAssert w.send(eoHttpAdmin, "sceneSettings", %*{})
  doAssert w.ensureScene() and w.scene.id.string == settingsWindowId(fromId.string)
  let panel = w.scene
  doAssert panel.state{"from"}.getStr() == fromId.string
  doAssert w.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": toId.string})
  doAssert panel.state{"away"}.getBool(), $panel.state
  doAssert hostSceneFor(settingsWindowId(fromId.string).SceneId) == panel
  doAssert panel.state{"from"}.getStr() == fromId.string
  # Opened from the other scene: an instance of its own, the first left open.
  doAssert w.ensureScene()
  doAssert w.send(eoHttpAdmin, "sceneSettings", %*{})
  doAssert w.ensureScene() and w.scene != panel and w.scene.id.string == settingsWindowId(toId.string)
  doAssert w.scene.state{"from"}.getStr() == toId.string
  doAssert panel.state{"away"}.getBool() and panel.state{"from"}.getStr() == fromId.string
  doAssert hostSceneFor(settingsWindowId(fromId.string).SceneId) == panel
  # The frame page: one window, the plain id, over the scene those are for.
  doAssert w.send(eoHttpAdmin, "sceneSettings", %*{"page": "frame"})
  doAssert w.ensureScene() and w.scene.id.string == SceneSettingsId
  doAssert w.scene.state{"from"}.getStr() == toId.string
  # Its "Current scene" row (`{page: "scene"}` from the page): that scene's
  # settings in their own window, not back.
  doAssert w.send(eoScene, "sceneSettings", %*{"page": "scene"})
  doAssert w.ensureScene() and w.scene.id.string == settingsWindowId(toId.string)
  doAssert w.scene.state{"from"}.getStr() == toId.string
  # Off: one scene at a time again, nothing kept.
  w.setWindowed(false)
  doAssert w.windows.len == 0 and hostSceneFor.isNil and not builtInScenesStay

# A desktop learns each scene's own window size from `app.frame.scenes`
# (`settings.windowSize`): off the host's own list, the switcher's (an
# ESP32's catalog, or the loaded scenes: loadedSceneListing, the browser's).
block windowed_listing_carries_window_sizes:
  # And its icon and category (`settings.icon` / `settings.category`,
  # docs/scene-icons.md): a value that is not a path is no icon; the category
  # is the scene's text as it is (the desktops trim it).
  var sized = parseJson($scenes)
  sized[1]["settings"]["windowSize"] = %"480x480"
  sized[1]["settings"]["icon"] = %" M12 2L2 22h20z "
  sized[0]["settings"]["icon"] = %"<svg/>"
  sized[1]["settings"]["category"] = %" Real time "
  sized[1]["settings"]["opens"] = %"pdf epub"
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($sized)))
  let fromId = "fixtures/dispatcher/switchFrom".SceneId
  let toId = "fixtures/dispatcher/switchTo".SceneId
  doAssert sized[1]["id"].getStr() == toId.string
  let w = SingleSceneHost(frameConfig: config, logger: logger)
  w.sceneOrder = proc (): seq[SceneId] = @[fromId, toId]
  let listing = sceneSwitcherListing
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    {.cast(gcsafe).}:
      loadedSceneListing(@["fixtures/dispatcher/switchFrom".SceneId, "fixtures/dispatcher/switchTo".SceneId,
        "fixtures/dispatcher/gone".SceneId])
  w.setWindowed(true)
  var listed = windowSceneListing()
  doAssert listed.len == 3, $listed
  doAssert listed[0]{"windowSize"}.isNil, $listed
  doAssert listed[1]{"windowSize"}.getStr() == "480x480", $listed
  doAssert listed[0]{"icon"}.isNil, $listed
  doAssert listed[1]{"icon"}.getStr() == "M12 2L2 22h20z", $listed
  doAssert listed[0]{"category"}.isNil, $listed
  doAssert listed[1]{"category"}.getStr() == " Real time ", $listed
  doAssert listed[0]{"opens"}.isNil, $listed
  doAssert listed[1]{"opens"}.getStr() == "pdf epub", $listed
  # A scene in the order that is not loaded: its id alone.
  doAssert listed[2] == %*{"id": "fixtures/dispatcher/gone", "name": ""}, $listed
  sceneSwitcherListing = proc (): seq[SwitcherEntry] {.nimcall, gcsafe.} =
    @[SwitcherEntry(id: "fixtures/dispatcher/switchTo", name: "To", windowSize: "640x480", icon: "M0 0h24v24H0z",
      category: "Weather", opens: "txt")]
  listed = windowSceneListing()
  doAssert listed.len == 1 and listed[0]{"windowSize"}.getStr() == "640x480", $listed
  doAssert listed[0]{"icon"}.getStr() == "M0 0h24v24H0z", $listed
  doAssert listed[0]{"category"}.getStr() == "Weather", $listed
  doAssert listed[0]{"opens"}.getStr() == "txt", $listed
  w.setWindowed(false)
  sceneSwitcherListing = listing
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))
  echo "window sizes listed ok"

# ------------------------------------------- windows where memory is short
#
# An ESP32 runs a desktop's windows too, but only so many at once, the one in
# front included (app_runtime.windowLimit: 2 on an 8 MB board): a scene brought
# to the front lets the window kept longest ago go, a window asked for past the
# limit takes the place of one the desktop no longer has open, else stays
# empty, and without a desktop the frame keeps one scene, as it always did.
block windows_where_memory_is_short:
  deviceMemoryBytesOverride = 8 * 1024 * 1024 - 65536
  doAssert windowLimit() == 2
  let layoutJsx = "export function get(app) { return <div className=\"flex flex-col w-full h-full\"><yield /></div> }"
  let layout = %*{"id": "tests/desk", "name": "Desk", "settings": {"execution": "interpreted",
    "refreshInterval": 60, "backgroundColor": "#000000", "isLayout": true}, "fields": [],
    "apps": {"ui": {"name": "ui", "category": "data", "version": "1.0.0", "fields": [],
      "output": [{"name": "image", "type": "image"}],
      "sources": {"app.tsx": layoutJsx, "config.json": "{\"name\": \"ui\", \"output\": [{\"name\": \"image\", \"type\": \"image\"}], \"fields\": []}"}}},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "ui", "config": {}}},
      {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
      {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}
  proc scene(id: string, worn: bool): JsonNode =
    result = %*{"id": id, "name": id, "settings": {"execution": "interpreted", "refreshInterval": 300,
      "backgroundColor": "#000000"}, "fields": [], "apps": {},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
        {"id": "2", "type": "app", "data": {"keyword": "render/color", "config": {"color": "#ff0000"}}}],
      "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"}]}
    if worn:
      result["layout"] = %*{"sceneId": "tests/desk", "state": {}}
  let a = "tests/winA".SceneId
  let b = "tests/winB".SceneId
  let c = "tests/winC".SceneId
  let plain = "tests/plain".SceneId
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($(%*[layout,
    scene(a.string, true), scene(b.string, true), scene(c.string, true), scene(plain.string, false),
    scene("tests/plainToo", false)]))))
  let lim = SingleSceneHost(frameConfig: FrameConfig(width: 40, height: 40, rotate: 0,
    scalingMode: "cover", debug: false, saveAssets: %*false), logger: logger)
  lim.requestSelect = proc (sceneId: string): bool =
    lim.makeCurrent(sceneId.SceneId)
    true
  lim.sceneOrder = proc (): seq[SceneId] = @[a, b, c, plain, "tests/plainToo".SceneId]
  lim.start()
  lim.setWindowed(true)
  proc render() =
    discard lim.renderScene(ExecutionContext(scene: lim.scene, event: "render",
      payload: %*{}, image: newImage(40, 40), hasImage: true, loopIndex: 0, loopKey: "."))
  proc desk(open: varargs[string]) =
    ## What the desktop has open, as a layout's keepOpen writes it.
    let worn = if lim.scene.isNil: nil else: lim.scene.wornLayout
    doAssert not worn.isNil, "the scene wears the desk"
    worn.state["openScenes"] = %open
  proc show(id: SceneId) =
    doAssert lim.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": id.string})
    doAssert lim.ensureScene() and lim.scene.id == id

  # Without a desktop, one scene: the one left goes.
  lim.makeCurrent(plain)
  doAssert lim.ensureScene()
  render()
  show("tests/plainToo".SceneId)
  doAssert lim.windows.len == 0, "no desktop keeps the scene left"
  render()
  doAssert not builtInScenesStay, "no desktop: the built-in scenes go back as always"
  doAssert lim.send(eoHttpAdmin, "sceneSettings", %*{})
  doAssert lim.ensureScene() and lim.scene.id.string == SceneSettingsId, "the one settings, as always"

  # On a desktop the scene left stays in its window.
  show(a)
  render()
  desk(a.string)
  show(b)
  doAssert lim.windows.hasKey(a), "the desktop has it open: it stays"
  render()
  desk(a.string, b.string)
  render()
  doAssert lim.windows.hasKey(a), "open on the desktop, it outlives the pass"
  doAssert builtInScenesStay, "a desktop: the built-in scenes stay for their windows"
  # A third window past the limit, with both still open: it does not start.
  doAssert hostSceneFor(c).isNil, "past the limit, with nothing to let go"
  doAssert lim.windows.hasKey(a) and not lim.windows.hasKey(c)
  # The desktop closed A: C takes its place.
  desk(b.string, c.string)
  let third = hostSceneFor(c)
  doAssert not third.isNil and lim.windows.hasKey(c) and not lim.windows.hasKey(a)
  # Built-in scenes are not counted: B's settings over it, B and C kept.
  doAssert lim.send(eoHttpAdmin, "sceneSettings", %*{})
  doAssert lim.ensureScene() and isBuiltInScene(lim.scene.id.string)
  doAssert lim.windows.hasKey(b) and lim.windows.hasKey(c), "the settings take no scene's place"
  # A scene brought to the front lets the window kept longest ago go.
  show(a)
  doAssert not lim.windows.hasKey(c), "C was kept longest ago"
  doAssert lim.windows.hasKey(b)
  # The desktop gone (another layout, none): after the pass, nothing is kept.
  desk()
  render()
  doAssert lim.windows.len == 0, "no desktop, no windows"
  lim.setWindowed(false)

  # Where one scene runs at a time (the 13.3" E1004), the scene in front takes
  # that place: the one left is not kept, open on the desktop or not.
  deviceMemoryBytesOverride = 3 * 1024 * 1024
  doAssert windowLimit() == 1
  lim.setWindowed(true)
  show(plain)
  show(a)
  render()
  desk(a.string)
  doAssert not lim.keepsInWindow(a), "one at a time: nothing is kept for a window"
  show(b)
  doAssert lim.windows.len == 0, "the scene left went, open on the desktop or not"
  render()
  desk(a.string, b.string)
  doAssert hostSceneFor(a).isNil, "and no window starts beside the one in front"
  # A built-in scene takes no place (makeRoom): the frame page opened over the
  # scene in front (a swipe down from the top) leaves it running in its window behind them, the one
  # instance the desktop draws there. Kept aside as `covered` instead, its
  # window started a second instance of it (the Scene store twice on the
  # Advance 7.0", 400 KB of PSRAM, 2026-12-11).
  render()
  desk(b.string)
  let front = lim.scene
  doAssert front.id == b
  doAssert lim.keepsInWindow(b, SceneSettingsId.SceneId), "a built-in scene coming takes no place"
  doAssert not lim.keepsInWindow(b, c), "a scene coming takes the one place"
  doAssert lim.send(eoHttpAdmin, "sceneSettings", %*{"page": "frame"})
  doAssert lim.ensureScene() and lim.scene.id.string == SceneSettingsId
  doAssert lim.windows.getOrDefault(b, nil) == front, "B runs on in its window behind the frame page"
  doAssert lim.covered.isNil, "and is not kept aside a second way"
  doAssert hostSceneFor(b) == front, "the desktop's window of B is that instance, no second one"
  doAssert lim.send(eoHttpAdmin, "sceneSettings", %*{"page": "frame"})
  doAssert lim.ensureScene() and lim.scene == front, "the frame page closed: the same B in front"
  doAssert lim.windows.len == 0
  # Without a desktop the scene under the frame page is kept aside (`covered`),
  # and should a layout still draw it, it is that instance, never a second.
  desk()
  render()
  doAssert lim.send(eoHttpAdmin, "sceneSettings", %*{"page": "frame"})
  doAssert lim.ensureScene() and lim.scene.id.string == SceneSettingsId
  doAssert lim.windows.len == 0 and lim.covered == front, "no desktop: B kept aside, as before"
  doAssert hostSceneFor(b) == front, "a window of the covered scene is that instance"
  doAssert lim.windows.len == 0
  doAssert lim.send(eoHttpAdmin, "sceneSettings", %*{"page": "frame"})
  doAssert lim.ensureScene() and lim.scene == front
  lim.setWindowed(false)

  # Where two run, the window kept longest ago goes at the switch, before the
  # next scene starts beside them.
  deviceMemoryBytesOverride = 8 * 1024 * 1024 - 65536
  lim.setWindowed(true)
  show(a)
  render()
  desk(a.string)
  show(b)
  render()
  desk(a.string, b.string)
  doAssert lim.windows.len == 1 and lim.windows.hasKey(a)
  lim.makeCurrent(c)
  doAssert lim.windows.len == 1 and lim.windows.hasKey(b) and not lim.windows.hasKey(a),
    "B kept, A let go as it was left: two in all with C"
  lim.setWindowed(false)
  deviceMemoryBytesOverride = 0
  echo "windows where memory is short ok"

# A scene that wears another layout than the one parked lets the parked one go
# as its own starts: nobody wears it any more, and its interpreters held their
# memory until the next switch (NeXTSTEP's beside OS/2 Warp on a reTerminal
# E1004, 2026-11-19). The scenes it had open go to the new layout.
block another_layout_lets_the_parked_one_go:
  let layoutJsx = "export function get(app) { return <div className=\"flex flex-col w-full h-full\"><yield /></div> }"
  proc desk(id: string): JsonNode =
    %*{"id": id, "name": id, "settings": {"execution": "interpreted",
      "refreshInterval": 60, "backgroundColor": "#000000", "isLayout": true}, "fields": [],
      "apps": {"ui": {"name": "ui", "category": "data", "version": "1.0.0", "fields": [],
        "output": [{"name": "image", "type": "image"}],
        "sources": {"app.tsx": layoutJsx, "config.json": "{\"name\": \"ui\", \"output\": [{\"name\": \"image\", \"type\": \"image\"}], \"fields\": []}"}}},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
        {"id": "2", "type": "app", "data": {"keyword": "ui", "config": {}}},
        {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
      "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
        {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}
  proc wearing(id, layoutId: string): JsonNode =
    %*{"id": id, "name": id, "settings": {"execution": "interpreted", "refreshInterval": 300,
      "backgroundColor": "#000000"}, "fields": [], "apps": {},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
        {"id": "2", "type": "app", "data": {"keyword": "render/color", "config": {"color": "#ff0000"}}}],
      "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"}],
      "layout": {"sceneId": layoutId, "state": {}}}
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($(%*[
    desk("tests/deskOne"), desk("tests/deskTwo"), wearing("tests/inOne", "tests/deskOne"),
    wearing("tests/inTwo", "tests/deskTwo")]))))
  let h = SingleSceneHost(frameConfig: FrameConfig(width: 40, height: 40, rotate: 0,
    scalingMode: "cover", debug: false, saveAssets: %*false), logger: logger)
  h.requestSelect = proc (sceneId: string): bool =
    h.makeCurrent(sceneId.SceneId)
    true
  h.sceneOrder = proc (): seq[SceneId] = @["tests/inOne".SceneId, "tests/inTwo".SceneId]
  h.start()
  h.makeCurrent("tests/inOne".SceneId)
  doAssert h.ensureScene()
  discard h.renderScene(ExecutionContext(scene: h.scene, event: "render",
    payload: %*{}, image: newImage(40, 40), hasImage: true, loopIndex: 0, loopKey: "."))
  doAssert not h.scene.wornLayout.isNil and h.scene.wornLayout.id.string == "tests/deskOne"
  h.makeCurrent("tests/inTwo".SceneId)
  doAssert h.ensureScene()
  discard h.renderScene(ExecutionContext(scene: h.scene, event: "render",
    payload: %*{}, image: newImage(40, 40), hasImage: true, loopIndex: 0, loopKey: "."))
  doAssert h.scene.wornLayout.id.string == "tests/deskTwo"
  doAssert takeParkedLayout("tests/deskOne").isNil, "the first desk is not parked any more"
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))
  echo "another layout lets the parked one go ok"

# ------------------------------------------- the frame page beside the focus
#
# Two windows, a scene and the frame page, and the focus moved from the page to
# the scene: the page stays open in its window and still holds the frame's
# layout, with that layout's settings. The one layout instance goes along with the
# focus, so the page wears none there, and read off its own it said "No
# layout" (the Windows 98 Control Panel beside the Welcome, 2026-11-17).
block the_frame_page_keeps_the_frame_layout_when_the_focus_moves:
  let deskJsx = "export function get(app) { return <div className=\"flex w-full h-full\">" &
    "<div className=\"w-1/2 h-full\"><yield /></div>" &
    "<div className=\"w-1/2 h-full\"><Scene id=\"system/sceneSettings\" /></div></div> }"
  let desk = %*{"id": "tests/deskTwo", "name": "Desk two", "settings": {"execution": "interpreted",
    "refreshInterval": 60, "backgroundColor": "#000000", "isLayout": true, "desktop": true},
    "fields": [{"name": "look", "label": "Look", "type": "string", "value": "plain", "access": "public"}],
    "apps": {"ui": {"name": "ui", "category": "data", "version": "1.0.0", "fields": [],
      "output": [{"name": "image", "type": "image"}],
      "sources": {"app.tsx": deskJsx, "config.json": "{\"name\": \"ui\", \"output\": [{\"name\": \"image\", \"type\": \"image\"}], \"fields\": []}"}}},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "ui", "config": {}}},
      {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
      {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}
  let welcome = "tests/welcome".SceneId
  let shown = %*{"id": welcome.string, "name": "Welcome", "settings": {"execution": "interpreted",
    "refreshInterval": 300, "backgroundColor": "#000000"}, "fields": [], "apps": {},
    "layout": {"sceneId": "tests/deskTwo", "state": {}},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "render/color", "config": {"color": "#ff0000"}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"}]}
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($(%*[desk, shown]))))
  let savedRead = frameSettingsRead
  frameSettingsRead = proc (): JsonNode {.nimcall, gcsafe, raises: [].} =
    {.cast(gcsafe).}:
      result = %*{"rotate": 0, "renderScale": 0}
  let w = SingleSceneHost(frameConfig: FrameConfig(width: 400, height: 240, rotate: 0,
    scalingMode: "cover", debug: false, saveAssets: %*false), logger: logger)
  w.requestSelect = proc (sceneId: string): bool =
    w.makeCurrent(sceneId.SceneId)
    true
  w.sceneOrder = proc (): seq[SceneId] = @[welcome]
  w.start()
  w.setWindowed(true)
  proc render() =
    discard w.renderScene(ExecutionContext(scene: w.scene, event: "render",
      payload: %*{}, image: newImage(400, 240), hasImage: true, loopIndex: 0, loopKey: "."))
  proc layoutSettings(): bool =
    ## The layout's own field under the Layout select (the section's one
    ## field to type in), in what the page's last render laid out.
    for r in uiTarget(SceneSettingsId, mapSourceNodeId("app").int, create = false).regions:
      if r.field in 1'u8 .. 3'u8:
        return true
  w.makeCurrent(welcome)
  doAssert w.ensureScene()
  render()
  # The frame page, opened over the Welcome: its window has the focus.
  doAssert w.send(eoHttpAdmin, "sceneSettings", %*{"page": "frame"})
  doAssert w.ensureScene() and w.scene.id.string == SceneSettingsId
  let page = w.scene
  render()
  doAssert page.state{"page"}.getStr() == "frame"
  doAssert not page.wornLayout.isNil and page.wornLayout.id.string == "tests/deskTwo"
  doAssert page.heldLayout(layoutListing()) == "tests/deskTwo"
  # Its Layout section, as its row on the list opens it (the section's own
  # tests tap it: system/apps/tests/test_scene_settings.nim).
  page.state["section"] = %3
  render()
  doAssert layoutSettings(), "the layout's settings under its select"
  # The focus to the Welcome: the page stays open in its window, drawn there.
  doAssert w.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": welcome.string})
  doAssert w.ensureScene() and w.scene.id == welcome
  doAssert page.state{"away"}.getBool() and page.wornLayout.isNil, $page.state
  uiTarget(SceneSettingsId, mapSourceNodeId("app").int).regions.setLen(0)
  render()
  doAssert uiTarget(SceneSettingsId, mapSourceNodeId("app").int).regions.len > 0, "the page was drawn in its window"
  doAssert page.heldLayout(layoutListing()) == "tests/deskTwo", "the frame's layout, not none"
  doAssert layoutSettings(), "and its settings"
  # No press a scene made up is somebody at the frame: a scene may open the
  # page, and nothing it sends presses anything there, from beside it (the
  # target names the page's UI, the pointer goes to its window) or with the
  # page in front. The same from the panel, or an admin, does.
  proc backButton(): (string, float32, float32) =
    ## The page's Back, by its key and by its place in the frame: in its window
    ## on the right, or in front, the layout's <yield />, on the left.
    var said = ""
    var keyboard = false
    uiScreen([SceneSettingsId], said, keyboard)
    for element in parseJson("[" & said.strip(chars = {','}) & "]"):
      if element{"text"}.getStr() == "Back":
        result[0] = element{"id"}.getStr()
    for r in uiTarget(SceneSettingsId, mapSourceNodeId("app").int, create = false).regions:
      if ":" & $r.key in result[0]:
        result[1] = (if w.scene == page: 0'f32 else: 200'f32) + (r.visible[0] + r.visible[2]) / 2
        result[2] = (r.visible[1] + r.visible[3]) / 2
  proc press(origin: EventOrigin, how: string) =
    let (id, x, y) = backButton()
    doAssert id.len > 0 and x > 0, "no Back on the page"
    case how
    of "uiAction":
      discard w.send(origin, "uiAction", %*{"target":
        (if id.count(':') > 1: id else: id & ":" & SceneSettingsId), "do": "tap"})
    of "pointer":
      # As a driver reports it: 0 to PointerWireMax over the panel.
      let at = %*{"x": int(x / 400 * PointerWireMax), "y": int(y / 240 * PointerWireMax)}
      discard w.send(origin, "pointerDown", copy(at))
      discard w.send(origin, "pointerUp", at)
    else:
      for key in ["Tab", "Enter"]:
        discard w.send(origin, "keyDown", %*{"key": key})
        discard w.send(origin, "keyUp", %*{"key": key})
  proc section(): JsonNode = page.state{"section"}
  proc onLayoutSection() =
    page.state["section"] = %3
    render()
  for inFront in [false, true]:
    if inFront:
      doAssert w.send(eoScene, "sceneSettings", %*{"page": "frame"}), "a scene may open it"
      doAssert w.ensureScene() and w.scene == page
      render()
    for how in ["uiAction", "pointer", "keys"]:
      if how == "keys" and not inFront:
        continue # the keys are the scene's in front
      onLayoutSection()
      press(eoScene, how)
      doAssert section() == %3, how & " from a scene, in front: " & $inFront & ": " & $section()
      press(if how == "uiAction": eoHttpAdmin else: eoDriver, how)
      doAssert section() != %3, how & " from the panel, in front: " & $inFront
  onLayoutSection()
  doAssert w.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": welcome.string})
  doAssert w.ensureScene() and w.scene.id == welcome
  # And back: the same.
  doAssert w.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": SceneSettingsId})
  doAssert w.ensureScene() and w.scene == page
  render()
  doAssert page.heldLayout(layoutListing()) == "tests/deskTwo" and layoutSettings()
  w.setWindowed(false)
  frameSettingsRead = savedRead
  echo "the frame page keeps the frame's layout ok"

# A scene that cannot be built (a split's panel scene that is gone) keeps the frame's own keys and swipes: the held
# key still opens the scene list. The exception used to take every event with
# it, and the frame could only be left from its control plane (the UX bench,
# 2026-11-27).
block a_scene_that_fails_to_start_keeps_the_frame_map:
  let brokenId = "fixtures/broken".SceneId
  let fineId = "fixtures/dispatcher/switchFrom".SceneId
  var withBroken = copy(scenes)
  withBroken.add %*{"id": brokenId.string, "name": "Broken",
    "settings": {"execution": "interpreted", "refreshInterval": 300},
    "nodes": [{"id": "e1", "type": "event", "data": {"keyword": "render"}},
      {"id": "a1", "type": "scene", "data": {"keyword": "fixtures/noSuchScene", "config": {}}}],
    "edges": [{"id": "x1", "source": "e1", "sourceHandle": "next", "target": "a1", "targetHandle": "prev"}],
    "fields": []}
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($withBroken)))
  let mapConfig = FrameConfig(width: 320, height: 240, rotate: 0, scalingMode: "cover", device: "embedded",
    debug: false, saveAssets: %*false, eventMap: %*[
      {"event": "button", "match": {"label": "OK", "action": "longPress"}, "emit": "sceneSwitcher", "as": {}},
      {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {}}])
  let brokenHost = SingleSceneHost(frameConfig: mapConfig, logger: logger)
  var notes: seq[string]
  var picked: seq[string]
  brokenHost.note = proc (message: string) = notes.add message
  brokenHost.requestSelect = proc (sceneId: string): bool =
    picked.add(sceneId)
    brokenHost.makeCurrent(SceneId(sceneId))
    true
  # The broken scene in the middle of the frame's order: the arrows walk on
  # from it either way (below).
  let walkOrder = @[fineId, brokenId, "fixtures/dispatcher/third".SceneId]
  brokenHost.sceneOrder = proc (): seq[SceneId] = walkOrder
  brokenHost.start()
  localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
    {.cast(gcsafe).}:
      brokenHost.queue(origin, event, payload, scene)
  brokenHost.makeCurrent(brokenId)
  var threw = false
  try:
    discard brokenHost.ensureScene()
  except Exception:
    threw = true
  doAssert threw and brokenHost.scene.isNil, "the fixture scene must fail to build"
  # A press the scene alone could hear goes nowhere, and says so once.
  discard brokenHost.send(eoHttpWrite, "button", %*{"label": "OK", "role": "primary", "action": "press"})
  discard brokenHost.send(eoHttpWrite, "button", %*{"label": "OK", "role": "primary", "action": "press"})
  doAssert notes.countIt("failed to start" in it) == 1, $notes
  doAssert picked.len == 0, $picked
  # The held key is the frame's: the scene list opens over the broken scene.
  doAssert brokenHost.send(eoHttpWrite, "button", %*{"label": "OK", "role": "primary", "action": "longPress"})
  doAssert picked == @[SceneSwitcherId], $picked
  doAssert brokenHost.ensureScene() and brokenHost.scene.id.string == SceneSwitcherId
  # And from it, the way to a scene that works.
  doAssert brokenHost.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": fineId.string})
  doAssert brokenHost.ensureScene() and brokenHost.scene.id == fineId
  # Back on the broken one, a swipe down still opens its settings.
  brokenHost.makeCurrent(brokenId)
  discard brokenHost.send(eoDriver, "edgeSwipe", %*{"edge": "top", "direction": "down", "x": 16383, "y": 0})
  doAssert picked[^1].startsWith(SceneSettingsId), $picked
  # And the arrows walk on from it, either way: the next scene is the one
  # after it in the frame's order, not the first (with no instance to ask,
  # the walk began nowhere: `next` went to the list's first scene, which
  # here is the broken one itself, and `prev` to its last).
  for (direction, want) in [("next", walkOrder[2]), ("prev", walkOrder[0])]:
    brokenHost.makeCurrent(brokenId)
    picked.setLen(0)
    discard brokenHost.send(eoHttpWrite, "setCurrentScene", %*{"direction": direction})
    doAssert picked == @[want.string], direction & ": " & $picked
  # On a desktop too. There the dispatcher is handed the scene in front as
  # soon as it asks (`sceneFor`), and that start was not guarded: the held
  # key ended as an `event:error` and opened nothing.
  brokenHost.setWindowed(true)
  var errors: seq[string]
  brokenHost.logEntry = proc (entry: JsonNode) =
    if entry{"event"}.getStr() == "event:error": errors.add $entry
  brokenHost.makeCurrent(brokenId)
  picked.setLen(0)
  doAssert brokenHost.send(eoHttpWrite, "button", %*{"label": "OK", "role": "primary", "action": "longPress"})
  doAssert picked == @[SceneSwitcherId] and errors.len == 0, $picked & " " & $errors
  doAssert brokenHost.ensureScene() and brokenHost.scene.id.string == SceneSwitcherId
  brokenHost.setWindowed(false)
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))
  echo "a scene that fails to start keeps the frame's keys ok"

block a_locked_frame_sleeps_under_its_locks_picture:
  # docs/buttons.md "The screen lock": locked, the host draws the lock's
  # picture (the scene it shows, faded, or the lock screen scene's own) and
  # says its next pass is far off; the scene's own render asks draw nothing.
  proc colorScene(id, color: string, interval: float): JsonNode =
    %*{"id": id, "name": id, "settings": {"execution": "interpreted", "refreshInterval": interval},
      "nodes": [{"id": "e1", "type": "event", "data": {"keyword": "render"}},
        {"id": "a1", "type": "app", "data": {"keyword": "render/color", "config": {"color": color}}}],
      "edges": [{"id": "x1", "source": "e1", "sourceHandle": "next", "target": "a1", "targetHandle": "prev"}],
      "fields": []}
  let
    underId = "fixtures/lock/under".SceneId
    lockId = "fixtures/lock/screen".SceneId
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($(%*[
    colorScene(underId.string, "#ff0000", 0.05), colorScene(lockId.string, "#0000ff", 3600)]))))
  let lockRule = %*{"event": "button", "match": {"label": "L", "action": "longPress"}, "emit": "screenLock",
    "as": {"keys": [[0.5, 0]], "icons": "never"}}
  let lockConfig = FrameConfig(width: 32, height: 24, rotate: 0, scalingMode: "cover", device: "embedded",
    debug: false, saveAssets: %*false, eventMap: %*[lockRule])
  let lockHost = SingleSceneHost(frameConfig: lockConfig, logger: logger)
  var told: seq[bool]
  var kept: seq[string]
  lockHost.screenLocked = proc (locked: bool) = told.add locked
  lockHost.keepState = proc (scene: FrameScene, exported: ExportedInterpretedScene) = kept.add scene.id.string
  lockHost.start()
  localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
    {.cast(gcsafe).}:
      lockHost.queue(origin, event, payload, scene)
  lockHost.makeCurrent(underId)
  var nextSleep = -1.0
  proc pass(): ColorRGBX =
    ## One render pass, as the platforms make it; the picture's middle.
    doAssert lockHost.lockedOnOwnScene() or lockHost.ensureScene()
    let context = ExecutionContext(scene: lockHost.scene, event: "render", payload: %*{},
      image: newImage(32, 24), hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
    let image = lockHost.renderScene(context)
    doAssert not image.isNil
    nextSleep = context.nextSleep
    image[16, 12]
  proc holdL() =
    discard lockHost.takeRenderRequested()
    discard lockHost.send(eoDriver, "button", %*{"label": "L", "action": "longPress"})
  doAssert pass() == rgbx(255, 0, 0, 255)
  doAssert nextSleep < 0, "the scene's own interval paces it"

  holdL()
  doAssert lockHost.events.locked and lockHost.takeRenderRequested()
  let faded = pass()
  doAssert faded.r == 255 and faded.g in 120'u8 .. 135'u8, "the scene underneath, faded: " & $faded
  doAssert nextSleep > 86000, "asleep for a day, whatever the scene's interval: " & $nextSleep
  # The scene asks for its next frame (its interval is 50 ms): not drawn.
  lockHost.queue(eoScene, "render", %*{})
  discard lockHost.drainQueued()
  doAssert not lockHost.takeRenderRequested(), "a locked scene's own render ask draws nothing"

  holdL()
  doAssert not lockHost.events.locked and lockHost.takeRenderRequested()
  doAssert pass() == rgbx(255, 0, 0, 255)
  doAssert nextSleep < 0
  lockHost.queue(eoScene, "render", %*{})
  discard lockHost.drainQueued()
  doAssert lockHost.takeRenderRequested(), "unlocked, the scene draws again"

  # A lock screen scene: its picture as it drew it, the scene underneath
  # still resident, and what the lock scene keeps on disk written.
  lockRule["as"]["scene"] = %lockId.string
  let under = lockHost.scene
  holdL()
  doAssert lockHost.events.locked and lockHost.events.lockScene == lockId.string
  doAssert pass() == rgbx(0, 0, 255, 255)
  doAssert nextSleep > 3500 and nextSleep <= 3600, "the lock screen scene's own interval: " & $nextSleep
  doAssert lockHost.scene == under and lockHost.sceneId == some(underId)
  doAssert kept == @[lockId.string]
  doAssert getInterpretedScenes().hasKey(lockId)
  holdL()
  doAssert pass() == rgbx(255, 0, 0, 255)

  # The scene showing as its own lock screen (a clock that stays a clock): as
  # it draws itself, unfaded, at its own pace held to a minute, and what it
  # asks for in between is still not drawn.
  lockRule["as"]["scene"] = %underId.string
  holdL()
  doAssert lockHost.events.locked and lockHost.events.lockScene == underId.string
  doAssert lockHost.takeRenderRequested(), "the lock asks for its picture"
  doAssert pass() == rgbx(255, 0, 0, 255), "its own lock screen is not faded"
  doAssert nextSleep > 59 and nextSleep <= 60, "its 50 ms interval, a minute apart at least: " & $nextSleep
  doAssert lockHost.scene == under and kept == @[lockId.string], "no second instance of it is started"
  lockHost.queue(eoScene, "render", %*{})
  discard lockHost.drainQueued()
  doAssert not lockHost.takeRenderRequested()
  holdL()
  doAssert pass() == rgbx(255, 0, 0, 255) and nextSleep < 0

  # One that is not on the frame: the scene underneath, faded.
  lockRule["as"]["scene"] = %"fixtures/lock/gone"
  holdL()
  doAssert pass().g in 120'u8 .. 135'u8
  holdL()
  doAssert told == @[false, true, false, true, false, true, false, true, false], $told

  # A frame that woke locked (an ESP32 after its deep sleep): a key that does
  # not unlock builds no scene and asks for no picture, the keys that unlock
  # do both.
  lockRule["as"].delete("scene")
  let wokeHost = SingleSceneHost(frameConfig: lockConfig, logger: logger)
  wokeHost.start()
  wokeHost.makeCurrent(underId)
  discard wokeHost.takeRenderRequested()
  wokeHost.events.restoreLock(0)
  doAssert wokeHost.events.locked and wokeHost.scene.isNil
  discard wokeHost.send(eoDriver, "button", %*{"label": "R", "action": "press"})
  discard wokeHost.send(eoDriver, "gpio", %*{"label": "R", "pin": 5, "action": "down", "level": 0})
  doAssert wokeHost.scene.isNil and not wokeHost.takeRenderRequested(), "a stray key at a locked frame wakes no scene"
  discard wokeHost.send(eoDriver, "button", %*{"label": "L", "action": "longPress"})
  doAssert not wokeHost.events.locked and wokeHost.takeRenderRequested()
  localEventSink = nil
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))
  echo "a locked frame sleeps under its lock's picture ok"

# docs/events.md "Lifecycle": `open` every time a scene becomes the current
# one. Two switches with no render pass between them: the scene the frame
# came back to heard "close", so it hears "open" again, alone or on a
# desktop. A Pi's runner holds this host (runner.nim) and is held to the same
# in test_runner_loop.nim, "a scene the frame went to and left before it was
# drawn was open": it said "open" from its own render pass until 2026-12-30,
# and that pass saw the same scene as before and said nothing.
block a_scene_closed_is_opened_again_with_no_render_between:
  var heard: seq[(string, string)]
  proc plainInit(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
    FrameScene(id: sceneId, frameConfig: frameConfig, logger: logger, state: %*{}, refreshInterval: 60.0)
  proc plainRender(scene: FrameScene, context: ExecutionContext): Image = context.image
  let record = proc (self: FrameScene, context: ExecutionContext): void =
    if context.event in ["open", "close"]:
      heard.add((self.id.string, context.event))
  let
    here = "tests/single-scene-host/here".SceneId
    there = "tests/single-scene-host/there".SceneId
  var recorded = initTable[SceneId, ExportedInterpretedScene]()
  for id in [here, there]:
    recorded[id] = ExportedInterpretedScene(name: id.string, publicStateFields: @[], persistedStateKeys: @[],
      init: plainInit, render: plainRender, runEvent: record)
  replaceInterpretedScenesCache(recorded)
  for desktop in [false, true]:
    heard.setLen(0)
    let back = SingleSceneHost(frameConfig: config, logger: logger)
    back.requestSelect = proc (sceneId: string): bool =
      back.makeCurrent(sceneId.SceneId)
      true
    back.start()
    back.setWindowed(desktop)
    back.makeCurrent(here)
    doAssert back.ensureScene()
    doAssert back.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": there.string})
    doAssert back.send(eoHttpAdmin, "setCurrentScene", %*{"sceneId": here.string})
    doAssert back.ensureScene() and back.scene.id == here
    doAssert heard.filterIt(it[0] == here.string) ==
      @[(here.string, "open"), (here.string, "close"), (here.string, "open")], $heard
    # Every "close" a scene heard came after an "open" of its own.
    for id in [here, there]:
      var open = false
      for (scene, event) in heard:
        if scene == id.string:
          doAssert (event == "open") != open, $heard
          open = event == "open"
    back.setWindowed(false)
  replaceInterpretedScenesCache(buildInterpretedScenes(parseInterpretedSceneInputs($scenes)))
  echo "a scene closed is opened again with no render between ok"
