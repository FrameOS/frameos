import std/[json, tables, sequtils, strutils]
import ../interpreter
import ../types

# The "init" event of a scene (docs/events.md "Lifecycle"). A scene of nodes
# runs as the one app it is written as (docs/graph-to-app.md), and that app
# hears `init` as its own init(), when its interpreter starts:
# - before the scene's first frame, so that frame draws what it set, and once
#   for as long as the interpreter lives
# - a scene drawn inside another hears it once too
# - a key no filter lets through runs nothing and is in no log line

var logged: seq[JsonNode] = @[]

proc testConfig(): FrameConfig =
  FrameConfig(width: 4, height: 3, rotate: 0, scalingMode: "cover", debug: false, saveAssets: %*false)

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    logged.add(payload)
  logger.enable = proc() =
    logger.enabled = true
  logger.disable = proc() =
    logger.enabled = false
  logger

proc listener(id, event, stateKey: string, filter = ""): string =
  ## An event node wired to a logic/setAsState that marks `stateKey`.
  """{"id": "e-""" & id & """", "type": "event", "data": {"keyword": """" & event & """"""" &
    (if filter.len > 0: """, "config": """ & filter else: "") & """}},
  {"id": "a-""" & id & """", "type": "app", "data": {"keyword": "logic/setAsState",
    "config": {"stateKey": """" & stateKey & """", "valueJson": true, "debugLog": true}}}"""

proc wire(id: string): string =
  """{"id": "x-""" & id & """", "source": "e-""" & id & """", "sourceHandle": "next", "target": "a-""" &
    id & """", "targetHandle": "prev"}"""

let scenesJson = """[
  {"id": "tests/lifecycle/top", "name": "top", "settings": {"execution": "interpreted", "refreshInterval": 300},
   "nodes": [""" & listener("1", "init", "gotInit") & "," & listener("2", "keyDown", "gotKeyA",
      """{"key": "KEY_A"}""") & """],
   "edges": [""" & wire("1") & "," & wire("2") & """], "fields": []},
  {"id": "tests/lifecycle/child", "name": "child", "settings": {"execution": "interpreted", "refreshInterval": 300},
   "nodes": [""" & listener("1", "init", "childInit") & """],
   "edges": [""" & wire("1") & """], "fields": []},
  {"id": "tests/lifecycle/parent", "name": "parent", "settings": {"execution": "interpreted", "refreshInterval": 300},
   "nodes": [{"id": "e1", "type": "event", "data": {"keyword": "render"}},
             {"id": "s1", "type": "scene", "data": {"keyword": "tests/lifecycle/child", "config": {}}}],
   "edges": [{"id": "x1", "source": "e1", "sourceHandle": "next", "target": "s1", "targetHandle": "prev"}],
   "fields": []}
]"""

let inputs = parseInterpretedSceneInputs(scenesJson)
doAssert inputs.len == 3
setUploadedInterpretedScenes(buildInterpretedScenes(inputs))
resetInterpretedScenes()

proc initScene(id: string): InterpretedFrameScene =
  let config = testConfig()
  InterpretedFrameScene(init(id.SceneId, config, testLogger(config), %*{}))

proc render(scene: InterpretedFrameScene) =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".")
  runEvent(scene, context)

proc stateSets(key: string): int =
  ## The debug line a "set as state" writes each time it runs.
  logged.countIt(it{"event"}.getStr().startsWith("log:") and
    it{"message"}.getStr().startsWith("{\"key\":\"" & key & "\""))

block test_a_top_level_scene_hears_init_before_its_first_frame:
  logged.setLen(0)
  let scene = initScene("tests/lifecycle/top")
  scene.render()
  doAssert scene.state{"gotInit"}.getBool(), "init ran no listener: " & $scene.state
  doAssert stateSets("gotInit") == 1, $logged
  scene.render()
  doAssert stateSets("gotInit") == 1, "init ran again at the second render"

block test_a_child_scene_hears_init_exactly_once:
  logged.setLen(0)
  let parent = initScene("tests/lifecycle/parent")
  parent.render()
  doAssert parent.sceneNodes.len == 1
  for _, child in parent.sceneNodes:
    doAssert child.state{"childInit"}.getBool(), $child.state
  doAssert stateSets("childInit") == 1, "child init fired " & $stateSets("childInit") & " times"
  # Rendering the parent again draws the child again; it is not started again.
  parent.render()
  doAssert stateSets("childInit") == 1

block test_a_filtered_out_key_runs_nothing_and_is_not_logged:
  let scene = initScene("tests/lifecycle/top")
  scene.render()
  logged.setLen(0)
  var context = ExecutionContext(scene: scene, event: "keyDown", payload: %*{"key": "KEY_P", "code": 25},
    hasImage: false, loopIndex: 0, loopKey: ".")
  runEvent(scene, context)
  doAssert not scene.state.hasKey("gotKeyA")
  doAssert "KEY_P" notin $logged
  # The matching key runs the listener.
  context = ExecutionContext(scene: scene, event: "keyDown", payload: %*{"key": "KEY_A", "code": 30},
    hasImage: false, loopIndex: 0, loopKey: ".")
  runEvent(scene, context)
  doAssert scene.state{"gotKeyA"}.getBool()

echo "test_interpreter_lifecycle: ok"
