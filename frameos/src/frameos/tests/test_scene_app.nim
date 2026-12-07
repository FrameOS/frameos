## A scene that is one app (docs/scene-apps.md): `"app": "<key>"` and no
## nodes is read as the graph it stands for, and draws what that graph
## draws. docs/scene-app-fixtures.json pins the graph and which scenes are
## one app.

import std/[json, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../scene_app
import ../cloud/scene_guard

type LogStore = ref object
  entries: seq[JsonNode]

proc storeLogger(store: LogStore): Logger =
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = store.entries.add(payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc testConfig(width, height: int): FrameConfig =
  FrameConfig(name: "scene-app", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false)

proc samePixels(a, b: Image): bool =
  if a.width != b.width or a.height != b.height: return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a.data[a.dataIndex(x, y)] != b.data[b.dataIndex(x, y)]: return false
  true

suite "the app key":
  let boxApp = $(%*{"sources": {
    "app.tsx": "export function get() { return <div class=\"bg-blue-500 w-full h-full\" /> }",
    "config.json": $(%*{"name": "Box", "category": "data", "output": [{"name": "image", "type": "image"}]})}})

  test "a scene that names its app reads as the graph it stands for":
    let inputs = parseInterpretedSceneInputs("""[{"id": "tests/scene-app/compact", "name": "Compact",
      "app": "box", "apps": {"box": """ & boxApp & """}}]""",
      SceneFiles(kind: sfResident))
    check inputs.len == 1
    check inputs[0].app == "box"
    check inputs[0].nodes.len == 3
    check inputs[0].edges.len == 2
    # And it draws what the same scene written as its graph draws.
    var graphScene = parseJson("""{"id": "tests/scene-app/graph", "name": "Graph", "apps": {"box": """ &
      boxApp & """}}""")
    graphScene["nodes"] = sceneAppNodes("box")
    graphScene["edges"] = sceneAppEdges()
    let both = parseInterpretedSceneInputs($(%[graphScene]), SceneFiles(kind: sfResident)) & inputs
    check both[0].app == ""
    var uploaded = initTable[SceneId, ExportedInterpretedScene]()
    for id, exported in buildInterpretedScenes(both): uploaded[id] = exported
    setUploadedInterpretedScenes(uploaded)
    resetInterpretedScenes()
    var images: seq[Image]
    for id in ["tests/scene-app/graph", "tests/scene-app/compact"]:
      let scene = init(id.SceneId, testConfig(32, 24), storeLogger(LogStore()), %*{})
      var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
        loopIndex: 0, loopKey: ".", nextSleep: 0.0)
      images.add render(scene, context).copy()
    check samePixels(images[0], images[1])
    check images[1][5, 5].b > 200

  test "the key before or after apps, it is the same scene":
    for scene in ["""{"id": "x", "app": "box", "apps": {"box": """ & boxApp & """}}""",
                  """{"id": "x", "apps": {"box": """ & boxApp & """}, "app": "box"}"""]:
      let inputs = parseInterpretedSceneInputs("[" & scene & "]", SceneFiles(kind: sfResident))
      check inputs[0].app == "box"
      check inputs[0].nodes.len == 3

  test "an app that is not one of the scene's own is no app":
    for scene in ["""{"id": "x", "app": "render/image"}""",
                  """{"id": "x", "app": "box", "apps": {}}""",
                  """{"id": "x", "app": "box", "apps": {"box": "text"}}"""]:
      let inputs = parseInterpretedSceneInputs("[" & scene & "]", SceneFiles(kind: sfResident))
      check inputs[0].nodes.len == 0
      check inputs[0].app == ""
      check sceneAppKey(parseJson(scene)) == ""
      check sceneNodes(parseJson(scene)).len == 0

  test "a scene with nodes is its nodes, whatever its app says":
    let text = """{"id": "x", "app": "box", "apps": {"box": {}},
      "nodes": [{"id": "n", "type": "event", "data": {"keyword": "render"}}]}"""
    let scene = parseJson(text)
    check sceneAppKey(scene) == ""
    check sceneNodes(scene).len == 1
    let inputs = parseInterpretedSceneInputs("[" & text & "]", SceneFiles(kind: sfResident))
    check inputs[0].app == ""
    check inputs[0].nodes.len == 1

  test "docs/scene-app-fixtures.json: the graph and which scenes are one app":
    let fixtures = parseJson(readFile("../docs/scene-app-fixtures.json"))
    let graph = parseJson(($fixtures["graph"]).replace("$app", "clockFace"))
    check sceneAppNodes("clockFace") == graph["nodes"]
    check sceneAppEdges() == graph["edges"]
    for item in fixtures["key"]:
      checkpoint item["name"].getStr()
      check sceneAppKey(item["scene"]) == item["app"].getStr()

  test "the cloud's guard reads the app a scene is":
    let scenes = parseJson("""[{"id": "x", "app": "rstpSnapshot", "apps": {"rstpSnapshot": {"sources": {}}}}]""")
    check refusedCloudAppKeyword(scenes) == "rstpSnapshot"
