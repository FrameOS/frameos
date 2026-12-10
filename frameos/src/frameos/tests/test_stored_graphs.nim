## A frame runs its own stored graphs as apps (docs/graph-to-app.md "Written
## on a frame"): the converter the planes run, in the frame's QuickJS
## (graph_to_app.nim), and on a Linux frame the copy of its scenes it runs
## (stored_graphs.nim writes it, the loader takes it, graph_apps_file.nim).
##
## What the app made from a graph draws is test_graph_to_app.nim's. Here:
## that a frame writes the app a plane writes (the corpus's `sums`, which
## the planes' runner folds in node), that the scenes on disk are never
## changed, and when the copy is run.

import std/[json, options, os, strutils, tables, unittest]
import pixie
import ../graph_to_app
import ../graph_apps_file
import ../stored_graphs
import ../scenes
import ../types
import ../server/api
import ../interpreter

# Read before the working directory moves.
let fixtures = parseJson(readFile("../docs/graph-to-app-fixtures.json"))

proc stamp(written: JsonNode): JsonNode =
  ## What a written app says it was written from: config.json's `written`;
  ## nil for a graph written as the one app it stands for, which says nothing
  ## of itself and is in no sum.
  if written["app"].getStr() != "scene": return nil
  parseJson(written["apps"]["scene"]["sources"]["config.json"].getStr())["written"]

proc fold(stamps: seq[string]): string =
  ## As the corpus's generator and the planes' runner fold them.
  var h = 0'u32
  for stamp in stamps:
    for half in [stamp[0 .. 7], stamp[8 .. 15]]:
      h = h * 31'u32 + uint32(parseHexInt(half))
  toLowerAscii(toHex(h, 8))

proc scene(name: string): JsonNode =
  for item in fixtures["written"]:
    if item["name"].getStr() == name:
      return item["scene"].copy()
  doAssert false, "no such case: " & name

proc refused(name: string): JsonNode =
  for item in fixtures["refused"]:
    if item["name"].getStr() == name:
      return item["scene"].copy()
  doAssert false, "no such case: " & name

suite "the converter in the frame's QuickJS":
  test "a frame writes of every graph of the corpus what a plane writes":
    let writer = newGraphConverter()
    defer: writer.close()
    check not writer.started
    var fromSums, asSums, names: seq[string]
    for item in fixtures["written"]:
      let text = writer.asApp($item["scene"])
      check text.len > 0
      if text.len == 0:
        echo "not written: ", item["name"].getStr()
        continue
      let said = stamp(parseJson(text))
      if said.isNil: continue
      fromSums.add said["from"].getStr()
      asSums.add said["as"].getStr()
      names.add item["name"].getStr()
    check writer.started
    let sums = fixtures["sums"]
    if fold(fromSums) != sums["from"].getStr() or fold(asSums) != sums["as"].getStr():
      # Stale sums (the converter changed: run generate_graph_to_app_fixtures.py),
      # or QuickJS and node wrote two apps. Each graph's, to compare.
      for i, name in names:
        echo fromSums[i], " ", asSums[i], " ", name
    check fold(fromSums) == sums["from"].getStr()
    check fold(asSums) == sums["as"].getStr()

  test "what it does not write is left to the caller, and it goes on":
    let writer = newGraphConverter()
    defer: writer.close()
    for item in fixtures["refused"]:
      check writer.asApp($item["scene"]) == ""
    check writer.asApp("not JSON") == ""
    check writer.asApp("[]") == ""
    check writer.asApp($scene("a state field and a code node into an app's fields")).len > 0

type LogStore = ref object
  entries: seq[JsonNode]

proc storeLogger(store: LogStore): Logger =
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = store.entries.add(payload)
  logger.enable = proc() = discard
  logger.disable = proc() = discard
  logger

proc said(store: LogStore): JsonNode =
  for entry in store.entries:
    if entry{"event"}.getStr() == "graphs:asApps": result = entry

let dir = getTempDir() / ("frameos-stored-graphs-" & $getCurrentProcessId())
createDir(dir / "state")
setCurrentDir(dir)
putEnv("FRAMEOS_SCENES_JSON", dir / "scenes.json")

proc copyOnDisk(): JsonNode = parseJson(readFile(GraphAppsPath))

var problems: seq[string]

proc drawn(scenes: Table[SceneId, ExportedInterpretedScene], id: SceneId): Image =
  ## The scene as the runtime runs it off the disk: made, and rendered once.
  let config = FrameConfig(name: "stored-graphs", width: 64, height: 48, rotate: 0, scalingMode: "cover",
    debug: false, settings: %*{}, saveAssets: %*false, timeZone: "UTC", assetsPath: dir / "assets")
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if payload{"event"}.getStr().contains("error"): problems.add($payload)
  logger.enable = proc() = discard
  logger.disable = proc() = discard
  setUploadedInterpretedScenes(scenes)
  resetInterpretedScenes()
  let scene = init(id, config, logger, %*{})
  result = newImage(64, 48)
  let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: result,
    hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
  discard render(scene, context)

suite "a Linux frame's stored graphs":
  let bar = scene("a state field and a code node into an app's fields")
  bar["default"] = %true
  bar["eventMap"] = %*{"rules": [{"key": "A", "emit": "render"}]}
  bar["origin"] = %*{"href": "https://scenes.frameos.net/s/bar", "version": "2"}
  let barId = SceneId(bar["id"].getStr())
  let left = refused("a node that feeds itself")
  let leftId = SceneId(left["id"].getStr())
  let other = scene("a node's cache holds what it made")
  let otherId = SceneId(other["id"].getStr())
  let third = scene("JSON that could not be had leaves its node out and the flow running")
  let writer = newGraphConverter()
  let barApp = parseJson(writer.asApp($bar))
  let otherApp = parseJson(writer.asApp($other))
  let thirdApp = parseJson(writer.asApp($third))
  writer.close()

  test "the scenes on disk are loaded as they are until their apps are written":
    persistScenesPayload(%*[bar, left, otherApp])
    let loaded = loadInterpretedScenesFromDisk()
    check loaded.len == 3
    check not loaded[barId].oneApp
    check loaded[barId].nodes.len > 0
    check loaded[otherId].oneApp
    check not fileExists(GraphAppsPath)

  test "each graph is written as its app beside the scenes, which stay as they were":
    let scenesBefore = readFile(dir / "scenes.json")
    let fingerprint = deployedScenesFingerprint()
    let logs = LogStore()
    check storedGraphsAsApps(storeLogger(logs))
    check readFile(dir / "scenes.json") == scenesBefore
    # What the frame's API, its editor and a backend's sync read is the diagram still.
    check loadScenePayload() == %*[bar, left, otherApp]

    let copy = copyOnDisk()
    check copy.len == 3
    # The app a plane writes of it, with everything the install put on it.
    check copy[0] == barApp
    check copy[0]["default"].getBool()
    check copy[0]["eventMap"] == bar["eventMap"]
    check copy[0]["origin"] == bar["origin"]
    check not copy[0].hasKey("nodes")
    # What the converter does not write is the graph it was, an app the app it was.
    check copy[1] == left
    check copy[2] == otherApp
    check logs.said["written"] == %*[bar["id"]]
    check logs.said["kept"].len == 0
    check logs.said["left"] == %*[left["id"]]

    # The copy is what runs, its apps' files read from it.
    let loaded = loadInterpretedScenesFromDisk()
    check loaded.len == 3
    check loaded[barId].oneApp
    check loaded[barId].files.path == GraphAppsPath
    check not loaded[leftId].oneApp
    check loaded[otherId].oneApp
    # The deployed set is the one it was: an uploaded set made over it is
    # still the newer of the two (dropUploadsTheDeployReplaced).
    check deployedScenesFingerprint() == fingerprint

  test "the copy draws what the graph draws, its files read off the copy":
    let asApp = loadInterpretedScenesFromDisk()
    check asApp[barId].oneApp
    let fromCopy = drawn(asApp, barId)
    # The same scenes with no copy: the graph, written in memory when it starts.
    let meta = readFile(GraphAppsMetaPath)
    removeFile(GraphAppsMetaPath)
    let asGraph = loadInterpretedScenesFromDisk()
    check not asGraph[barId].oneApp
    let fromGraph = drawn(asGraph, barId)
    writeFile(GraphAppsMetaPath, meta)
    check problems.len == 0
    var differ, colors = 0
    for y in 0 ..< fromCopy.height:
      for x in 0 ..< fromCopy.width:
        if fromCopy[x, y] != fromGraph[x, y]: inc differ
        if fromCopy[x, y] != fromCopy[0, 0]: inc colors
    check differ == 0
    # Not two blank pictures.
    check colors > 0

  test "with the copy written, another start writes nothing":
    let before = readFile(GraphAppsPath)
    let counting = newGraphConverter()
    check not storedGraphsAsApps(storeLogger(LogStore()), counting)
    check counting.asked == 0
    check not counting.started
    check readFile(GraphAppsPath) == before

  test "scenes that changed are written again, and only they":
    persistScenesPayload(%*[bar, left, other, third])
    # The copy is of other scenes now: the scenes as they are, graphs and all.
    var loaded = loadInterpretedScenesFromDisk()
    check not loaded[barId].oneApp
    check not loaded[otherId].oneApp

    let counting = newGraphConverter()
    let logs = LogStore()
    check storedGraphsAsApps(storeLogger(logs), counting)
    counting.close()
    # `bar` is the graph it was; `left` is asked again, it may be written by now.
    check counting.asked == 3
    check logs.said["kept"] == %*[bar["id"]]
    check logs.said["written"] == %*[other["id"], third["id"]]
    check copyOnDisk() == %*[barApp, left, otherApp, thirdApp]
    loaded = loadInterpretedScenesFromDisk()
    check loaded[barId].oneApp
    check loaded[otherId].oneApp

  test "a copy another converter wrote, or one that cannot be read, is no copy":
    let meta = parseJson(readFile(GraphAppsMetaPath))
    let good = readFile(GraphAppsMetaPath)
    meta["converter"] = %"another converter"
    writeFile(GraphAppsMetaPath, $meta)
    check not loadInterpretedScenesFromDisk()[barId].oneApp
    # Everything is written again: what another converter wrote is not kept.
    let counting = newGraphConverter()
    check storedGraphsAsApps(storeLogger(LogStore()), counting)
    counting.close()
    check counting.asked == 4
    check readFile(GraphAppsMetaPath) == good
    check loadInterpretedScenesFromDisk()[barId].oneApp

    let copy = readFile(GraphAppsPath)
    writeFile(GraphAppsPath, copy[0 ..< copy.len div 2])
    let loaded = loadInterpretedScenesFromDisk()
    check loaded.len == 4
    check not loaded[barId].oneApp
    writeFile(GraphAppsPath, copy)

  test "a frame with no graph starts no converter and keeps no copy":
    persistScenesPayload(%*[barApp, otherApp])
    let counting = newGraphConverter()
    check not storedGraphsAsApps(storeLogger(LogStore()), counting)
    check not counting.started
    check not fileExists(GraphAppsPath)
    check not fileExists(GraphAppsMetaPath)
    check loadInterpretedScenesFromDisk()[barId].oneApp

  test "graphs the converter does not write stay graphs, and no scenes is no copy":
    persistScenesPayload(%*[left])
    let logs = LogStore()
    check not storedGraphsAsApps(storeLogger(logs))
    check logs.said["left"] == %*[left["id"]]
    check not fileExists(GraphAppsPath)
    check not loadInterpretedScenesFromDisk()[leftId].oneApp

    persistScenesPayload(%*[bar])
    check storedGraphsAsApps(storeLogger(LogStore()))
    removeFile(dir / "scenes.json")
    check not storedGraphsAsApps(storeLogger(LogStore()))
    check not fileExists(GraphAppsPath)
    check loadInterpretedScenesFromDisk().len == 0

suite "a Linux frame's uploaded set":
  # A cloud push or an upload, sent as graphs (state/uploaded.json): kept as
  # it was sent, and run from a copy of its own.
  let bar = scene("a state field and a code node into an app's fields")
  let barId = SceneId(bar["id"].getStr())
  let left = refused("a node that feeds itself")
  let leftId = SceneId(left["id"].getStr())
  let other = scene("a node's cache holds what it made")
  let otherId = SceneId(other["id"].getStr())
  let third = scene("JSON that could not be had leaves its node out and the flow running")
  let thirdId = SceneId(third["id"].getStr())
  let writer = newGraphConverter()
  let barApp = parseJson(writer.asApp($bar))
  let otherApp = parseJson(writer.asApp($other))
  let thirdApp = parseJson(writer.asApp($third))
  writer.close()
  let counting = newGraphConverter()
  uploadedGraphsWriter = counting

  proc sent(): JsonNode = parseJson(readFile(UPLOADED_SCENES_JSON_PATH))["scenes"]
  proc copy(): JsonNode = parseJson(readFile(UploadedGraphApps.path))

  test "the set stays as it was sent, and its graphs run as apps from a copy beside it":
    let (main, ids) = updateUploadedScenesFromPayload(%*{"scenes": [bar, left, otherApp], "source": "cloud"})
    check main.isSome
    check ids == @[barId, leftId, otherId]
    # What the frame's API hands back, and what a start reads again, is what was sent.
    check sent() == %*[bar, left, otherApp]
    check getUploadedScenePayload() == %*[bar, left, otherApp]
    check cloudUploadedScenesResident()
    # The copy: each graph the converter writes as the app a plane writes of it.
    check copy() == %*[barApp, left, otherApp]
    check counting.asked == 2
    let held = getUploadedInterpretedScenes()
    check held[barId].oneApp
    check held[barId].files.path == UploadedGraphApps.path
    check not held[leftId].oneApp
    check held[otherId].oneApp
    # The deployed scenes' copy is another file.
    check not fileExists(GraphAppsPath)

  test "the copy draws what the set as sent draws":
    problems.setLen(0)
    let fromCopy = drawn(getUploadedInterpretedScenes(), barId)
    # The same set with nobody to write its apps: the graph, written in memory when it starts.
    let hook = uploadedGraphsAsAppsHook
    uploadedGraphsAsAppsHook = nil
    discard updateUploadedScenesFromPayload(%*{"scenes": [bar, left, otherApp], "source": "cloud"}, persistPayload = false)
    uploadedGraphsAsAppsHook = hook
    check not getUploadedInterpretedScenes()[barId].oneApp
    let fromGraph = drawn(getUploadedInterpretedScenes(), barId)
    check problems.len == 0
    var differ, colors = 0
    for y in 0 ..< fromCopy.height:
      for x in 0 ..< fromCopy.width:
        if fromCopy[x, y] != fromGraph[x, y]: inc differ
        if fromCopy[x, y] != fromCopy[0, 0]: inc colors
    check differ == 0
    check colors > 0

  test "read again at a start, nothing is written again":
    let before = readFile(UploadedGraphApps.path)
    let asked = counting.asked
    setUploadedScenesLoadedForTest(false)
    loadUploadedScenes()
    check counting.asked == asked
    check readFile(UploadedGraphApps.path) == before
    check getUploadedInterpretedScenes()[barId].oneApp
    check sent() == %*[bar, left, otherApp]

  test "a set that changed is written again, and only what changed in it":
    let asked = counting.asked
    discard updateUploadedScenesFromPayload(%*{"scenes": [bar, left, other, third]})
    # `bar` is the graph it was; `left` is asked again, it may be written by now.
    check counting.asked == asked + 3
    check copy() == %*[barApp, left, otherApp, thirdApp]
    check sent() == %*[bar, left, other, third]
    check getUploadedInterpretedScenes()[thirdId].oneApp
    check not cloudUploadedScenesResident()

  test "a set with no graph in it has no copy, and the copy goes with the set":
    discard updateUploadedScenesFromPayload(%*{"scenes": [barApp, otherApp]})
    check not fileExists(UploadedGraphApps.path)
    check not fileExists(UploadedGraphApps.meta)
    check getUploadedInterpretedScenes()[barId].oneApp
    check getUploadedInterpretedScenes()[barId].files.path == UPLOADED_SCENES_JSON_PATH

    # An upload made over a deployed set...
    persistScenesPayload(%*[otherApp])
    reloadInterpretedScenes()
    discard updateUploadedScenesFromPayload(%*{"scenes": [bar]})
    check fileExists(UploadedGraphApps.path)
    # ... that a deploy of a scene of its id replaces (dropUploadsTheDeployReplaced):
    # the set is empty, and gone.
    persistScenesPayload(%*[barApp])
    reloadInterpretedScenes()
    applyDeployToUploads()
    check not fileExists(UPLOADED_SCENES_JSON_PATH)
    check not fileExists(UploadedGraphApps.path)
    check not fileExists(UploadedGraphApps.meta)

  uploadedGraphsWriter = nil
  counting.close()

removeDir(dir)
