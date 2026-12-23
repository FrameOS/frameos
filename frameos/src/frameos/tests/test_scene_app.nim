## A scene that is one app (docs/scene-apps.md): `"app": "<key>"` and no
## nodes. The runtime runs it as that app (interpreter.runSceneApp). The same
## scene written as the graph it stands for (what a runtime from before `app`
## is sent, and what such a frame has stored) is written back as an app when
## it starts (docs/graph-to-app.md) and must draw the same.
## docs/scene-app-fixtures.json pins the graph and which scenes are one app;
## every offline sample that is one is rendered both ways, and as it is
## written logs no error.

import std/[json, os, sequtils, sets, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../scene_app
import ../utils/memory
import ../js_runtime/app_runtime
import ../cloud/scene_guard
import ./repo_scenes

type LogStore = ref object
  entries: seq[JsonNode]

proc storeLogger(store: LogStore): Logger =
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = store.entries.add(payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc testConfig(width = 800, height = 480, debug = false): FrameConfig =
  FrameConfig(name: "scene-app", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: debug, settings: %*{}, saveAssets: %*false)

proc samePixels(a, b: Image): bool =
  if a.width != b.width or a.height != b.height: return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a.data[a.dataIndex(x, y)] != b.data[b.dataIndex(x, y)]: return false
  true

proc upload(inputs: seq[FrameSceneInput]) =
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs): uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

proc renderOnce(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc appSources(source: string, entry = "app.tsx"): JsonNode =
  %*{"sources": {entry: source,
    "config.json": $(%*{"name": "App", "category": "data", "output": [{"name": "image", "type": "image"}]})}}

proc compact(id, source: string, entry = "app.tsx"): string =
  $(%*[{"id": id, "name": id, "app": "box", "apps": {"box": appSources(source, entry)}}])

const BlueBox = "export function get() { return <div class=\"bg-blue-500 w-full h-full\" /> }"

suite "the app key":
  test "a scene that names its app is that app, and no node is made of it":
    let inputs = parseInterpretedSceneInputs(compact("tests/scene-app/compact", BlueBox),
      SceneFiles(kind: sfResident))
    check inputs.len == 1
    check inputs[0].app == "box"
    check inputs[0].nodes.len == 0
    check inputs[0].edges.len == 0
    # The names of the graph it stands for are numbered as the editor numbers
    # them (frameRuntimeErrors.ts: its nodes, then its edges), so the node id
    # in a log line is the node the editor takes it for.
    var ids: seq[int]
    for name in sceneNodes(parseJson(compact("tests/scene-app/compact", BlueBox))[0]):
      ids.add mapSourceNodeId(name["id"].getStr()).int
    for edge in sceneEdges(parseJson(compact("tests/scene-app/compact", BlueBox))[0]):
      ids.add mapSourceNodeId(edge["id"].getStr()).int
    check ids == @[ids[0], ids[0] + 1, ids[0] + 2, ids[0] + 3, ids[0] + 4]

  test "the key before or after apps, it is the same scene":
    let apps = $appSources(BlueBox)
    for scene in ["""{"id": "x", "app": "box", "apps": {"box": """ & apps & """}}""",
                  """{"id": "x", "apps": {"box": """ & apps & """}, "app": "box"}"""]:
      let inputs = parseInterpretedSceneInputs("[" & scene & "]", SceneFiles(kind: sfResident))
      check inputs[0].app == "box"
      check inputs[0].nodes.len == 0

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

# ---------------------------------------------------------------- the app alone

proc asGraph(compactScenes: string): string =
  ## The same scenes written as the graph each stands for (scene_app.nim):
  ## what a runtime from before `app` is sent.
  let scenes = parseJson(compactScenes)
  for scene in scenes:
    scene["nodes"] = sceneAppNodes(scene["app"].getStr())
    scene["edges"] = sceneAppEdges()
    scene.delete("app")
  $scenes

proc renderApp(sceneId, scenes: string, config: FrameConfig): tuple[image: Image, log: seq[JsonNode]] =
  upload(parseInterpretedSceneInputs(scenes, SceneFiles(kind: sfResident)))
  let store = LogStore()
  let scene = init(sceneId.SceneId, config, storeLogger(store), %*{})
  # A scene that is one app stands on that app alone, however it was written.
  check InterpretedFrameScene(scene).appNode.int != 0
  check not InterpretedFrameScene(scene).app.isNil
  store.entries.setLen(0)
  result.image = renderOnce(scene)
  result.log = store.entries

proc painted(image: Image): bool =
  ## Something was drawn: not one color all over.
  let first = image[0, 0]
  for pixel in image:
    if pixel != first: return true

suite "a scene that is one app runs as that app":
  test "it draws what its app draws":
    let direct = renderApp("tests/scene-app/blue", compact("tests/scene-app/blue", BlueBox), testConfig(32, 24))
    check direct.image[5, 5].b > 200

  test "written as the graph it stands for, it is the same picture":
    let scenes = compact("tests/scene-app/graph", BlueBox)
    check parseInterpretedSceneInputs(asGraph(scenes), SceneFiles(kind: sfResident))[0].app == ""
    let direct = renderApp("tests/scene-app/graph", scenes, testConfig(32, 24))
    let graph = renderApp("tests/scene-app/graph", asGraph(scenes), testConfig(32, 24))
    check samePixels(direct.image, graph.image)
    check graph.image[5, 5].b > 200

  test "an app that throws: its error is painted and logged":
    # As a Pi runs it, and as an ESP32 does (the error painted into the live
    # canvas there).
    for embedded in [false, true]:
      setSimulatedEmbedded(embedded)
      let run = renderApp("tests/scene-app/throws", compact("tests/scene-app/throws",
        "export function get() { throw new Error('feed returned HTTP 403') }", "app.ts"), testConfig(64, 48))
      check "feed returned HTTP 403" in $run.log
      check run.image.painted
    setSimulatedEmbedded(false)

  test "an app that returns no picture: an error, painted and logged":
    for embedded in [false, true]:
      setSimulatedEmbedded(embedded)
      for k, source in ["export function get() { return 'no picture' }",
                        "export function get() { return null }"]:
        let id = "tests/scene-app/nothing" & $k
        let run = renderApp(id, compact(id, source, "app.ts"), testConfig(64, 48))
        check run.log.len > 0
        check run.image.painted
    setSimulatedEmbedded(false)

  test "the debug profile names the app and what draws it":
    let run = renderApp("tests/scene-app/profile", compact("tests/scene-app/profile",
      "export function get() { return <div class=\"bg-red-500 w-full h-full\" /> }"),
      testConfig(64, 48, debug = true))
    var profiled: seq[(string, bool)]
    for entry in run.log:
      if entry{"event"}.getStr() == "interpreter:node:profile":
        profiled.add (entry["keyword"].getStr(), entry["dataNode"].getBool())
    check profiled == @[("box", true), ("render/image", false)]

# ---------------------------------------------------------------- the samples

const SamplesDir = "../repo/scenes/samples"
# What reaches the network or the host and so draws differently between two
# renders: a bracketing render of the sample skips whatever still disagrees
# with itself.
let skipTemplates = toHashSet(["Gallery", "Scene store", "Browser", "Flights Above Me",
  "Transit departures (Boston, USA)", "Transit departures (GTFS-Realtime, any country)",
  "Transit departures (London, UK)", "Transit departures (Norway)",
  # Open-Meteo, Lichess, the map tiles and GitHub answer with no key
  "Mega weather", "Weather dial", "Weather horizon", "Weather in words", "Weather window",
  "Weather year",
  "World clock", "Sun and moon", "Chess puzzle of the day", "Map", "Github stars",
  # The Internet Archive too, and the film is picked at random: two renders
  # in three can agree by chance and the third not (a red shard, 2026-12-10)
  "Archive films",
  # tado°'s sign-in, asked for a new code at the first render of a frame
  # never signed in
  "Tado thermostat",
  # Bluesky's, Formula 1's and Energy-Charts' public APIs, Plex's sign-in,
  # Philips' bridge discovery
  "Bluesky", "Formula 1", "Electricity prices (Europe)", "Plex", "Philips Hue",
  # upload.frameos.net, asked for a session at the first render
  # (test_upload_to_frame_scene.nim plays the relay)
  "Upload to frame",
  # Radio Browser's station directory, read at the first render
  "Internet radio"])

# What draws the frame's error picture until it is given a key, an album, a
# server, a folder of photos or a camera, and the two that fetch a
# photo from the network: the same picture both ways, with an error line.
let needsSomething = toHashSet(["Unsplash image", "OpenAI image", "Haiku of the hour", "MiniGPT", "Google Photos",
  "Immich", "SD card image", "Ken Burns slideshow", "Webcam RSTP", "Wikimedia Commons",
  "Split screen"])

proc errors(entries: seq[JsonNode]): seq[string] =
  for entry in entries:
    if "error" in entry{"event"}.getStr().toLowerAscii(): result.add $entry

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

suite "a field with a settingsKey":
  test "reads as the service key while it is empty, as one app and as a graph, and is in no state":
    let app = %*{"sources": {
      "app.tsx": "export function get(app) { app.log('config ' + app.config.key + ' state ' + app.state.token);" &
        " return <div class=\"bg-blue-500 w-full h-full\" /> }",
      "config.json": $(%*{"name": "App", "category": "data", "settings": ["openAI"],
        "output": [{"name": "image", "type": "image"}],
        "fields": [{"name": "key", "type": "string", "value": "", "settingsKey": "openAI.apiKey"}]})}}
    let fields = %*[{"name": "token", "type": "string", "value": "", "access": "public", "persist": "disk",
      "settingsKey": "openAI.apiKey"}]
    let one = $(%*[{"id": "tests/scene-app/keyed", "name": "keyed", "app": "box", "apps": {"box": app},
      "fields": fields}])
    # Only the app of a scene that is one app has the scene's fields for its
    # own: in a scene of nodes a state field is anybody's, and stays empty.
    for (scenes, state) in [(one, "sk-test"), (asGraph(one), "undefined")]:
      upload(parseInterpretedSceneInputs(scenes, SceneFiles(kind: sfResident)))
      let store = LogStore()
      let config = testConfig()
      config.settings = %*{"openAI": {"apiKey": "sk-test"}}
      let id = "tests/scene-app/keyed".SceneId
      let scene = interpreter.init(id, config, storeLogger(store), %*{})
      discard renderOnce(scene)
      let said = store.entries.mapIt($it).join("\n")
      checkpoint said
      check said.contains("config sk-test state " & state)
      check not ($scene.state).contains("sk-test")

  test "is held to its own app's settings list in a graph, whatever another app there asks for":
    proc app(settings: JsonNode): JsonNode =
      %*{"sources": {"app.ts": "export function get(app) { app.log('key ' + (app.config.key || 'none')); return '#ff0000' }",
        "config.json": $(%*{"name": "App", "category": "data", "settings": settings,
          "output": [{"name": "color", "type": "color"}],
          "fields": [{"name": "key", "type": "string", "settingsKey": "openAI.apiKey"}]})}}
    proc node(id, kind: string, data: JsonNode): JsonNode = %*{"id": id, "type": kind, "data": data}
    proc edge(a, ah, b, bh: string): JsonNode =
      %*{"id": a & b, "source": a, "sourceHandle": ah, "target": b, "targetHandle": bh}
    let scenes = $(%*[{"id": "tests/scene-app/two", "name": "two",
      "apps": {"asks": app(%*["openAI"]), "silent": app(%*[])}, "fields": [],
      "nodes": [node("ev", "event", %*{"keyword": "render"}),
        node("one", "app", %*{"keyword": "render/color", "config": {}}),
        node("two", "app", %*{"keyword": "render/color", "config": {}}),
        node("asks", "app", %*{"keyword": "asks", "config": {}}),
        node("silent", "app", %*{"keyword": "silent", "config": {}})],
      "edges": [edge("ev", "next", "one", "prev"), edge("one", "next", "two", "prev"),
        edge("asks", "fieldOutput", "one", "fieldInput/color"),
        edge("silent", "fieldOutput", "two", "fieldInput/color")]}])
    upload(parseInterpretedSceneInputs(scenes, SceneFiles(kind: sfResident)))
    let store = LogStore()
    let config = testConfig()
    config.settings = %*{"openAI": {"apiKey": "sk-test"}}
    let scene = interpreter.init("tests/scene-app/two".SceneId, config, storeLogger(store), %*{})
    discard renderOnce(scene)
    let said = store.entries.mapIt($it).join("\n")
    checkpoint said
    check said.count("key sk-test") == 1
    check said.count("key none") == 1

suite "the service keys a scene was granted":
  test "are read off its origin, and another scene's grant is not its own":
    let app = %*{"sources": {"app.tsx": "export function get(app) { app.log('key ' + (frameos.getSetting('openAI', 'apiKey') ||" &
        " 'none') + ' field ' + (app.config.apiKey || 'none') + ' state ' + (app.state.token || 'none'));" &
        " return <div class=\"bg-blue-500 w-full h-full\" /> }",
      "config.json": $(%*{"name": "App", "category": "data", "settings": ["openAI"],
        "output": [{"name": "image", "type": "image"}],
        "fields": [{"name": "apiKey", "type": "string", "value": "", "settingsKey": "openAI.apiKey"}]})}}
    proc scene(id: string, origin: JsonNode): JsonNode =
      %*{"id": id, "name": id, "app": "box", "apps": {"box": app}, "origin": origin,
        "fields": [{"name": "token", "type": "string", "value": "", "settingsKey": "openAI.apiKey"}]}
    upload(parseInterpretedSceneInputs($(%*[scene("granted", %*{"settings": ["openAI"]}),
      scene("refused", %*{"settings": []}), scene("own", %*{})]), SceneFiles(kind: sfResident)))
    let config = testConfig()
    config.settings = %*{"openAI": {"apiKey": "sk-test"}}
    for (id, said) in [("granted", "key sk-test field sk-test state sk-test"),
        ("refused", "key none field none state none"), ("own", "key sk-test field sk-test state sk-test")]:
      let store = LogStore()
      discard renderOnce(interpreter.init(id.SceneId, config, storeLogger(store), %*{}))
      check ($store.entries).contains(said)

  test "hold an app's field in a scene of nodes too":
    let app = %*{"sources": {"app.tsx": "export function get(app) { app.log('field ' + (app.config.apiKey || 'none'));" &
        " return <div class=\"bg-blue-500 w-full h-full\" /> }",
      "config.json": $(%*{"name": "App", "category": "data", "settings": ["openAI"],
        "output": [{"name": "image", "type": "image"}],
        "fields": [{"name": "apiKey", "type": "string", "value": "", "settingsKey": "openAI.apiKey"}]})}}
    let config = testConfig()
    config.settings = %*{"openAI": {"apiKey": "sk-test"}}
    for (grants, said) in [(%*["openAI"], "field sk-test"), (%*[], "field none")]:
      let one = $(%*[{"id": "graph", "name": "graph", "app": "box", "apps": {"box": app}, "fields": [],
        "origin": {"settings": grants}}])
      upload(parseInterpretedSceneInputs(asGraph(one), SceneFiles(kind: sfResident)))
      let store = LogStore()
      discard renderOnce(interpreter.init("graph".SceneId, config, storeLogger(store), %*{}))
      check ($store.entries).contains(said)

suite "the samples":
  test "every offline sample that is one app draws the same written as the graph it stands for":
    var compared, skipped, quiet, failed: seq[string]
    for kind, templateDir in walkDir(SamplesDir):
      if kind != pcDir or not fileExists(templateDir / "scenes.json"): continue
      let templateName = templateDir.splitPath().tail
      if templateName in skipTemplates: continue
      let asWritten = repoScenes(templateDir / "scenes.json")
      # The same scenes with the graph each one stands for in place of `app`.
      var asGraphs = asWritten.copy()
      var ids: seq[string]
      for scene in asGraphs:
        let key = sceneAppKey(scene)
        if key.len == 0: continue
        scene["nodes"] = sceneAppNodes(key)
        scene["edges"] = sceneAppEdges()
        scene.delete("app")
        ids.add scene["id"].getStr()
      if ids.len == 0: continue
      let apps = parseInterpretedSceneInputs($asWritten)
      let graphs = parseInterpretedSceneInputs($asGraphs)
      for id in ids:
        let label = templateName & " / " & id
        var images: array[3, Image]
        for k, inputs in [graphs, apps, graphs]:
          upload(inputs)
          let store = LogStore()
          let scene = init(id.SceneId, testConfig(), storeLogger(store), %*{})
          # One app either way: as it is written, and written back from its graph.
          check InterpretedFrameScene(scene).appNode.int != 0
          images[k] = renderOnce(scene)
          # As it is written, a sample that needs nothing starts and draws
          # with no error line.
          if k == 1 and templateName notin needsSomething:
            if errors(store.entries).len > 0: failed.add label & ": " & errors(store.entries).join(" ")
            else: quiet.add label
        if not samePixels(images[0], images[2]):
          skipped.add label
          continue
        check samePixels(images[1], images[0])
        if not samePixels(images[1], images[0]):
          echo "  differs: ", label
          # `FRAMEOS_SCENE_APP_SHOTS=<dir>`: both pictures, for the eye.
          let dir = getEnv("FRAMEOS_SCENE_APP_SHOTS")
          if dir.len > 0:
            createDir(dir)
            images[1].writeFile(dir / id & "-app.png")
            images[0].writeFile(dir / id & "-graph.png")
        compared.add label
    echo "test_scene_app: ", compared.len, " samples compared pixel-exact, ", skipped.len,
      " drew differently from themselves (", skipped.join(", "), ")"
    for line in failed: echo "  logged an error: ", line
    echo "test_scene_app: ", quiet.len, " samples that need nothing drew with no error line"
    check compared.len >= 90
    check failed.len == 0
    check quiet.len >= 85
