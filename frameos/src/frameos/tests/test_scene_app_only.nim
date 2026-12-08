## The apps-only build: `-d:frameosNoGraph` (this test's .nims), a FrameOS
## with no node graph in it (docs/greenfield.md step 1.7). A scene is an app
## (docs/scene-apps.md) or it does not start. The build has no compiler, no
## program, no planner and none of the built-in Nim apps, because nothing in
## it calls them: this test is what keeps that build compiling and running,
## and renders every offline sample that is one app in it.
##
## That it draws what the full build draws is test_scene_app.nim's: the
## render of a scene that is one app is the same code in both builds, and
## that test holds it to the scene's graph, pixel for pixel.

import std/[json, os, sets, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../scene_app
import ../utils/memory

type LogStore = ref object
  entries: seq[JsonNode]

proc storeLogger(store: LogStore): Logger =
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = store.entries.add(payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc testConfig(width = 800, height = 480): FrameConfig =
  FrameConfig(name: "scene-app-only", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", settings: %*{}, saveAssets: %*false)

proc upload(inputs: seq[FrameSceneInput]) =
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs): uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

proc renderOnce(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc errors(entries: seq[JsonNode]): seq[string] =
  for entry in entries:
    let event = entry{"event"}.getStr()
    if "error" in event.toLowerAscii(): result.add $entry

proc appSources(source: string, entry = "app.tsx"): JsonNode =
  %*{"sources": {entry: source,
    "config.json": $(%*{"name": "App", "category": "data", "output": [{"name": "image", "type": "image"}]})}}

const BlueBox = "export function get() { return <div class=\"bg-blue-600 w-full h-full\" /> }"

suite "the apps-only build":
  test "it is one":
    check not GraphRuntime

  test "a scene that is one app renders":
    upload(parseInterpretedSceneInputs($(%*[{"id": "tests/app-only/blue", "name": "Blue", "app": "box",
      "apps": {"box": appSources(BlueBox)}}]), SceneFiles(kind: sfResident)))
    let store = LogStore()
    let scene = init("tests/app-only/blue".SceneId, testConfig(32, 24), storeLogger(store), %*{})
    let image = renderOnce(scene)
    check image[5, 5].b > 200
    check errors(store.entries).len == 0
    let s = InterpretedFrameScene(scene)
    check s.graph.isNil
    check s.appsByNodeId.len == 1

  test "an app that throws has its error painted and logged":
    upload(parseInterpretedSceneInputs($(%*[{"id": "tests/app-only/throws", "name": "Throws", "app": "box",
      "apps": {"box": appSources("export function get() { throw new Error('feed returned HTTP 403') }", "app.ts")}}]),
      SceneFiles(kind: sfResident)))
    let store = LogStore()
    let scene = init("tests/app-only/throws".SceneId, testConfig(64, 48), storeLogger(store), %*{})
    discard renderOnce(scene)
    check "feed returned HTTP 403" in $store.entries

  test "a scene of nodes does not start, and says why":
    var graphScene = %*{"id": "tests/app-only/graph", "name": "Graph", "apps": {"box": appSources(BlueBox)}}
    graphScene["nodes"] = sceneAppNodes("box")
    graphScene["edges"] = sceneAppEdges()
    upload(parseInterpretedSceneInputs($(%[graphScene]), SceneFiles(kind: sfResident)))
    var message = ""
    try:
      discard init("tests/app-only/graph".SceneId, testConfig(32, 24), storeLogger(LogStore()), %*{})
    except CatchableError as e:
      message = e.msg
    check "node graph" in message

# ---------------------------------------------------------------- the samples

const SamplesDir = "../repo/scenes/samples"
# What reaches the network or the host (test_scene_app.nim's list).
let skipTemplates = toHashSet(["Gallery", "Scene store", "Browser",
  "Transit departures (Boston, USA)", "Transit departures (GTFS-Realtime, any country)",
  "Transit departures (London, UK)", "Transit departures (Norway)"])

proc couldBeOneApp(scene: JsonNode): string =
  ## The app of a sample written as the graph of one app, "" for any other
  ## (test_scene_app.nim's rule: only a test asks, the runtime never looks at
  ## a graph's shape), so this test renders such a sample the short way until
  ## the sample is written so itself.
  let nodes = scene{"nodes"}
  let edges = scene{"edges"}
  if nodes.isNil or nodes.len != 3 or edges.isNil or edges.len != 2: return ""
  var event, image, app = ""
  for node in nodes:
    let data = node{"data"}
    let keyword = data{"keyword"}.getStr()
    let config = data{"config"}
    let bare = config.isNil or (config.kind == JObject and config.len == 0)
    if data.isNil or data.hasKey("cache") or data.hasKey("sources"): return ""
    if node{"type"}.getStr() == "event":
      if keyword != "render" or not bare: return ""
      event = node{"id"}.getStr()
    elif node{"type"}.getStr() != "app":
      return ""
    elif keyword == "render/image":
      if config.isNil or config.kind != JObject or config{"placement"}.getStr() != "stretch": return ""
      for key, value in config:
        if key != "placement" and not (key == "blendMode" and value.getStr() == "normal"): return ""
      image = node{"id"}.getStr()
    else:
      if not bare or scene{"apps", keyword}.isNil or scene{"apps", keyword}.kind != JObject: return ""
      app = node{"id"}.getStr()
      result = keyword
  if event.len == 0 or image.len == 0 or app.len == 0: return ""
  var flow, value = false
  for edge in edges:
    if edge{"source"}.getStr() == event and edge{"target"}.getStr() == image and
        edge{"sourceHandle"}.getStr() == "next" and edge{"targetHandle"}.getStr() == "prev":
      flow = true
    elif edge{"source"}.getStr() == app and edge{"target"}.getStr() == image and
        edge{"sourceHandle"}.getStr() == "fieldOutput" and edge{"targetHandle"}.getStr() == "fieldInput/image":
      value = true
  if not (flow and value): return ""

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

suite "the samples in the apps-only build":
  test "every offline sample that is one app starts and draws":
    var drew, failed: seq[string]
    for kind, templateDir in walkDir(SamplesDir):
      if kind != pcDir or not fileExists(templateDir / "scenes.json"): continue
      let templateName = templateDir.splitPath().tail
      if templateName in skipTemplates: continue
      let scenes = parseJson(readFile(templateDir / "scenes.json"))
      var ids: seq[string]
      for scene in scenes:
        if sceneAppKey(scene).len > 0:
          ids.add scene["id"].getStr()
          continue
        let key = couldBeOneApp(scene)
        if key.len == 0: continue
        scene.delete("nodes")
        scene.delete("edges")
        scene["app"] = %key
        ids.add scene["id"].getStr()
      if ids.len == 0: continue
      upload(parseInterpretedSceneInputs($scenes))
      for id in ids:
        let label = templateName & " / " & id
        let store = LogStore()
        try:
          let scene = init(id.SceneId, testConfig(), storeLogger(store), %*{})
          let image = renderOnce(scene)
          if image.isNil or image.width != 800 or errors(store.entries).len > 0:
            failed.add label & ": " & errors(store.entries).join(" ")
          else:
            drew.add label
        except CatchableError as e:
          failed.add label & ": " & e.msg
    for line in failed: echo "  failed: ", line
    echo "test_scene_app_only: ", drew.len, " samples drew in the apps-only build"
    check failed.len == 0
    check drew.len >= 80
