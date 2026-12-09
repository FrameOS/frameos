## A scene's node graph written as one app (docs/graph-to-app.md): the
## converter is frontend/src/utils/sceneGraphToApp.ts, one file for every
## place a scene is saved, and here it runs in the frame's own QuickJS, as an
## app. Each graph is then run both ways, on its program and as the app made
## from it, and must draw the same pixels and hold the same state:
## docs/graph-to-app-fixtures.json (a graph for every kind of node the
## converter writes, with the events it is sent), and every graph of
## e2e/scenes it can write. What it cannot write yet it refuses, by node.
##
## `FRAMEOS_GRAPH_TO_APP_SCENES=<dir>` adds a folder of scenes.json files to
## the second half (the sample graphs of an older checkout, say).

import std/[algorithm, json, os, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../values
import ../utils/app_images
import ../utils/http_client
import ../utils/image
import ../utils/memory
import ../js_runtime/app_runtime

type LogStore = ref object
  entries: seq[JsonNode]

proc storeLogger(store: LogStore): Logger =
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = store.entries.add(payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc testConfig(width = 800, height = 480): FrameConfig =
  FrameConfig(name: "graph-to-app", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, timeZone: "UTC")

proc samePixels(a, b: Image): bool =
  if a.width != b.width or a.height != b.height: return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a.data[a.dataIndex(x, y)] != b.data[b.dataIndex(x, y)]: return false
  true

proc differing(a, b: Image): tuple[pixels, levels: int] =
  ## How many pixels differ, and by how many levels of a channel at most.
  if a.width != b.width or a.height != b.height: return (-1, 255)
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      let p = a.data[a.dataIndex(x, y)]
      let q = b.data[b.dataIndex(x, y)]
      if p != q:
        inc result.pixels
        for (u, v) in [(p.r, q.r), (p.g, q.g), (p.b, q.b), (p.a, q.a)]:
          result.levels = max(result.levels, abs(u.int - v.int))

proc upload(scene: JsonNode) =
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs($(%[scene]), SceneFiles(kind: sfResident))):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

# ---------------------------------------------------------------- the converter

const ConverterPath = "../frontend/src/utils/sceneGraphToApp.ts"

const ConverterApp = """
import { graphToApp } from './sceneGraphToApp'
export function get(app) {
  return JSON.stringify(graphToApp(JSON.parse(app.config.scene)))
}
"""

var convertApp: AppRoot
var converterScene: FrameScene
var converterErrors: seq[string]

proc graphToApp(scene: JsonNode): JsonNode =
  ## `graphToApp(scene)` of the converter, run as a JS app: `{scene, problems, notes}`.
  if convertApp.isNil:
    let frame = FrameConfig(width: 64, height: 48, rotate: 0, scalingMode: "cover", debug: false,
      saveAssets: %*false, settings: %*{}, timeZone: "UTC",
      js: JsRuntimeConfig(executionTimeoutMs: -1, memoryLimitMb: -1, maxStackKb: -1))
    var logger = Logger(frameConfig: frame, enabled: true)
    logger.log = proc(payload: JsonNode) =
      if payload.hasKey("error"): converterErrors.add payload["error"].getStr()
    logger.enable = proc() = discard
    logger.disable = proc() = discard
    converterScene = FrameScene(id: "tests/graph-to-app/converter".SceneId, frameConfig: frame, state: %*{},
      logger: logger)
    let node = DiagramNode(id: 1.NodeId, nodeType: "app", data: %*{"keyword": "converter", "config": {}})
    convertApp = initDynamicJsApp("converter", node, converterScene, %*{
      "app.ts": ConverterApp,
      "sceneGraphToApp.ts": readFile(ConverterPath),
      "config.json": $(%*{"name": "Converter", "category": "data",
        "fields": [{"name": "scene", "type": "text"}], "output": [{"name": "result", "type": "string"}]})})
  convertApp.setDynamicJsAppField("scene", VString($scene))
  converterErrors.setLen(0)
  let context = ExecutionContext(scene: converterScene, event: "render", payload: %*{}, hasImage: false)
  let answer = convertApp.getDynamicJsApp(context)
  if converterErrors.len > 0:
    raise newException(ValueError, "the converter threw: " & converterErrors.join("; "))
  parseJson(answer.asString())

# ---------------------------------------------------------------- both ways

type Run = object
  images: seq[Image]   ## one per render step
  states: seq[JsonNode] ## the scene's state after every step
  sleeps: seq[float]   ## what each render asked to sleep
  log: seq[JsonNode]

proc run(scene: JsonNode, config: FrameConfig, steps: JsonNode): Run =
  ## A scene from its start through the steps: each an event, a render's
  ## picture kept.
  upload(scene)
  let store = LogStore()
  let instance = init(scene["id"].getStr().SceneId, config, storeLogger(store), %*{})
  for step in steps:
    let event = step["event"].getStr()
    var context = ExecutionContext(scene: instance, event: event,
      payload: (if step.hasKey("payload"): step["payload"].copy() else: %*{}),
      hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: 0.0)
    if event == "render":
      result.images.add render(instance, context).copy()
      result.sleeps.add context.nextSleep
    elif event == "setSceneState":
      # What the dispatcher does with it (event_loop.nim): the state changes.
      for key, value in step["payload"]["state"]: instance.state[key] = value
    else:
      runEvent(instance, context)
    result.states.add instance.state.copy()
  result.log = store.entries

proc errors(log: seq[JsonNode]): seq[string] =
  for entry in log:
    let event = entry{"event"}.getStr()
    # An event every listener filtered out is said so by the program; an app has no such line.
    if event == "runEvent:noListenerMatched": continue
    if "error" in event.toLowerAscii() or entry.hasKey("error"):
      result.add $entry

# The photo a `photo` case fetches: 100x100, red over green over blue.
var asDevice = false

proc photo(): Image =
  result = newImage(100, 100)
  for y in 0 ..< 100:
    let color = if y < 33: rgba(230, 20, 20, 255) elif y < 67: rgba(20, 200, 20, 255) else: rgba(20, 20, 230, 255)
    for x in 0 ..< 100:
      result[x, y] = color

proc stubDownload(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  ## As a host answers (the photo at its own size) or as a device does
  ## (decoded into the target it was offered, under the fit asked for).
  if target.isNil or not asDevice:
    return (photo(), "")
  let mode = case fit
    of fitContain: "contain"
    of fitStretch: "stretch"
    else: "cover"
  scaleAndDrawImage(target, photo(), mode)
  (target, "")

proc offline(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  ## No request of a scene of the tree leaves the test.
  (503, "")

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

let fixtures = parseJson(readFile("../docs/graph-to-app-fixtures.json"))

suite "docs/graph-to-app-fixtures.json":
  for item in fixtures["written"]:
    let name = item["name"].getStr()
    test name:
      let graph = item["scene"]
      let answer = graphToApp(graph)
      checkpoint $answer["problems"]
      check answer["problems"].len == 0
      let app = answer["scene"]
      check app.kind == JObject
      if app.kind != JObject: continue
      # A scene that is one app: no nodes, its app one of its own.
      check not app.hasKey("nodes")
      check app["app"].getStr() == "scene"
      check app["apps"]["scene"]["sources"].hasKey("config.json")
      check app["id"] == graph["id"]
      check app{"fields"} == graph{"fields"}
      check app{"settings"} == graph{"settings"}
      let config = testConfig(item["frame"]["width"].getInt(), item["frame"]["height"].getInt())
      let modes = if item{"photo"}.getBool(): @[false, true] else: @[false]
      for device in modes:
        asDevice = device
        if item{"photo"}.getBool(): contextDownloadHook = stubDownload
        let asGraph = run(graph, config, item["steps"])
        let asApp = run(app, config, item["steps"])
        contextDownloadHook = nil
        checkpoint (if device: "as a device decodes" else: "as a host decodes")
        if item{"fails"}.getBool():
          check errors(asGraph.log).len > 0
          check errors(asApp.log).len > 0
        else:
          check errors(asGraph.log) == newSeq[string]()
          check errors(asApp.log) == newSeq[string]()
        check asGraph.images.len == asApp.images.len
        for i in 0 ..< min(asGraph.images.len, asApp.images.len):
          checkpoint "render " & $(i + 1) & ": " & $differing(asGraph.images[i], asApp.images[i]).pixels & " pixels differ"
          if item{"pixels"}.getBool(true): check samePixels(asGraph.images[i], asApp.images[i])
        check asGraph.states == asApp.states
        check asGraph.sleeps == asApp.sleeps

  for item in fixtures["refused"]:
    let name = item["name"].getStr()
    test "refused: " & name:
      let answer = graphToApp(item["scene"])
      check answer["scene"].kind == JNull
      var kinds: seq[string]
      for problem in answer["problems"]:
        check problem["message"].getStr().len > 0
        if problem["kind"].getStr() notin kinds: kinds.add problem["kind"].getStr()
      var want: seq[string]
      for kind in item["kinds"]: want.add kind.getStr()
      check sorted(kinds) == sorted(want)

# ---------------------------------------------------------------- the graphs there are

proc sceneFiles(dir: string): seq[string] =
  for path in walkDirRec(dir):
    if path.endsWith(".json") and not path.endsWith("template.json"): result.add path
  result.sort()

suite "the graphs of e2e/scenes":
  test "every graph the converter writes draws what its program draws":
    var dirs = @["../e2e/scenes"]
    let more = getEnv("FRAMEOS_GRAPH_TO_APP_SCENES")
    if more.len > 0: dirs.add more
    var compared, unsettled, refused, differs, failing: seq[string]
    var graphs = 0
    var why = initCountTable[string]()
    for dir in dirs:
      for path in sceneFiles(dir):
        let parsed = parseJson(readFile(path))
        for graph in (if parsed.kind == JArray: parsed.elems else: @[parsed]):
          if graph.kind != JObject or graph{"nodes"}.isNil or graph["nodes"].len == 0: continue
          inc graphs
          let label = path.splitFile().name & (if parsed.kind == JArray: " / " & graph{"name"}.getStr() else: "")
          let answer = graphToApp(graph)
          if answer["scene"].kind != JObject:
            refused.add label
            var kinds: seq[string]
            for problem in answer["problems"]:
              if problem["kind"].getStr() notin kinds: kinds.add problem["kind"].getStr()
            for kind in kinds: why.inc kind
            continue
          let frame = graph{"e2eFrame"}
          let config = if frame.isNil: testConfig(320, 480)
            else: testConfig(frame["width"].getInt(), frame["height"].getInt())
          var steps = %*[{"event": "render"}]
          for event in graph{"e2eEvents"}.getElems():
            if event.kind == JObject and event.hasKey("event"):
              steps.add %*{"event": event["event"], "payload": event{"payload"}}
              steps.add %*{"event": "render"}
          # The scenes of the tree run with no network: a picture one fetches
          # is the test's photo, as a host answers. A folder handed in runs
          # as it is.
          let ours = dir == dirs[0]
          asDevice = false
          contextDownloadHook = if ours: stubDownload else: nil
          jsHttpRequestHook = if ours: offline else: nil
          # The graph twice around the app: one that draws differently from
          # itself (the network, a clock no test pins) settles nothing.
          let first = run(graph, config, steps)
          let asApp = run(answer["scene"], config, steps)
          let second = run(graph, config, steps)
          var settled = first.images.len == second.images.len
          for i in 0 ..< min(first.images.len, second.images.len):
            if not samePixels(first.images[i], second.images[i]): settled = false
          if not settled:
            unsettled.add label
            # One of the tree's that no longer settles has left the comparison: say so.
            if ours: check settled
            continue
          checkpoint label
          # A graph that fails draws its error both ways: that compares nothing.
          if ours: check errors(first.log) == newSeq[string]()
          var same = asApp.images.len == first.images.len and asApp.states == first.states
          for i in 0 ..< min(asApp.images.len, first.images.len):
            if not samePixels(asApp.images[i], first.images[i]):
              same = false
              let d = differing(asApp.images[i], first.images[i])
              echo "  differs: ", label, ", render ", i + 1, ": ", d.pixels, " pixels, by ", d.levels, " levels at most"
              for line in errors(asApp.log): echo "    ", line[0 ..< min(line.len, 300)]
          # In a folder handed in, a graph that fails (a key it has not got, a
          # server that is away) and its app that fails alike are no comparison.
          if not same: differs.add label
          elif errors(first.log).len > 0: failing.add label
          else: compared.add label
          # The scenes of the tree are held exactly; a folder handed in is a report.
          if ours: check same
    contextDownloadHook = nil
    jsHttpRequestHook = nil
    why.sort()
    var reasons: seq[string]
    for kind, count in why: reasons.add kind & " " & $count
    echo "test_graph_to_app: ", graphs, " graphs: ", compared.len, " written as an app and the same picture, ",
      unsettled.len, " written and drew differently from themselves (", unsettled.join(", "), "), ",
      differs.len, " written and a different picture (", differs.join(", "), "), ",
      failing.len, " written and failing as their graph fails (", failing.join(", "), "), ",
      refused.len, " not written yet (by node: ", reasons.join(", "), ")"
    check compared.len >= 30
