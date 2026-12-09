## A scene's node graph written as one app (docs/graph-to-app.md): the
## converter is frontend/src/utils/sceneGraphToApp.ts, one file for every
## place a scene is saved, and here it runs in the frame's own QuickJS, as an
## app. Each graph is then run both ways, on its program and as the app made
## from it, and must draw the same pixels and hold the same state:
## docs/graph-to-app-fixtures.json (a graph for every kind of node the
## converter writes, with the events it is sent), and every graph of
## e2e/scenes it can write. What it cannot write yet it refuses, by node.
## Text, splits, fills and SVG are drawn by the calls the built-in apps are
## (`frameos.text`, `frameos.split`, the canvas of the render), so their
## pixels are held too. One kind of picture is held as a picture and not by
## its pixels (`alike`): an error drawn in words, which the app writes as a
## UI where the built-in app painted it. The graphs of e2e/scenes run twice,
## as a host and as a board with a color e-paper panel (`asBoard`): the
## panel's automatic fit, memory and decodes into a target are where a graph
## and its app differed on a frame and nowhere else.
##
## `FRAMEOS_GRAPH_TO_APP_SCENES=<dir>` adds a folder of scenes.json files to
## the second half (the sample graphs of an older checkout, say).

import std/[algorithm, base64, json, math, os, posix, strutils, tables, unittest]
import pixie
import apps/data/rstpSnapshot/app as camera_app
import apps/data/chromiumScreenshot/app as browser_app
import ../local_access
import ../interpreter
import ../types
import ../values
import ../utils/app_images
import ../utils/asset_colors
import ../utils/dither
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

proc testConfig(width = 800, height = 480, assetsPath = ""): FrameConfig =
  FrameConfig(name: "graph-to-app", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, timeZone: "UTC",
    assetsPath: assetsPath,
    # What a QR code of the frame's own address reads: its host, port and key.
    frameHost: "frame.test", framePort: 8787, frameAccess: "private", frameAccessKey: "a-key-of-the-frame",
    httpsProxy: HttpsProxyConfig())

# The files a case reads (Local Image): written under the frame's assets
# folder ($ASSETS) or a folder beside it ($FILES), and the case then names
# those folders wherever it said the two.
let filesRoot = getTempDir() / ("frameos-graph-to-app-" & $getCurrentProcessId())

proc putFiles(files: JsonNode) =
  for path, bytes in files:
    createDir(path.parentDir)
    writeFile(path, decode(bytes.getStr()))

proc withFiles(item: JsonNode): JsonNode =
  ## The case with its files on disk and their folders named; the case as it
  ## is when it has none.
  removeDir(filesRoot)
  if not item.hasKey("files"): return item
  let folders = [("$ASSETS", filesRoot / "assets"), ("$FILES", filesRoot / "files")]
  for (_, folder) in folders: createDir(folder)
  var text = $item
  for (name, folder) in folders: text = text.replace(name, folder)
  result = parseJson(text)
  putFiles(result["files"])

# How many pictures a URL with "another" in it answered this run: each time
# another picture, as a random photo's address does.
var another = 0
# The same of a camera and of a browser whose host is named "another".
var filmed, pagesTaken = 0
# The frame's memory as the browser app reads it (a fixture's `ram`).
var ramKb = 4_000_000
let cameraDir = getTempDir() / ("frameos-graph-to-app-camera-" & $getCurrentProcessId())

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

const TextApart = 20
const ViewApart = 2
  ## Levels a channel may be apart under a view that moves over a picture
  ## (Zoom & Pan): the fixtures' `near`, which says why.
  ## An error a built-in app drew as words (a download that failed) is the
  ## UI layer's text in the app, set anew: no pixel of it is held, the
  ## picture is. Every 32-pixel tile's mean color within this many levels of
  ## the graph's; a line that is missing was 28.

proc apart(a, b: Image, tile = 32): int =
  ## How far apart two pictures are where their pixels are not the same: the
  ## most a tile's mean color differs, in levels. Text set again by another
  ## typesetter moves a pixel or two and is antialiased anew, which a tile's
  ## mean hardly sees; a line that is gone, or half the size, it does.
  if a.width != b.width or a.height != b.height: return 255
  for ty in countup(0, a.height - 1, tile):
    for tx in countup(0, a.width - 1, tile):
      var sum: array[3, int]
      var count = 0
      for y in ty ..< min(ty + tile, a.height):
        for x in tx ..< min(tx + tile, a.width):
          let p = a.data[a.dataIndex(x, y)]
          let q = b.data[b.dataIndex(x, y)]
          sum[0] += p.r.int - q.r.int
          sum[1] += p.g.int - q.g.int
          sum[2] += p.b.int - q.b.int
          inc count
      for channel in sum: result = max(result, abs(channel) div max(count, 1))

proc within(a, b: Image, levels: int): bool =
  ## No channel of any pixel further apart than `levels`.
  if a.width != b.width or a.height != b.height: return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      let p = a.data[a.dataIndex(x, y)]
      let q = b.data[b.dataIndex(x, y)]
      if abs(p.r.int - q.r.int) > levels or abs(p.g.int - q.g.int) > levels or
          abs(p.b.int - q.b.int) > levels or abs(p.a.int - q.a.int) > levels:
        return false
  true

proc alike(asGraph, asApp: Image, words: bool, near = 0): bool =
  ## The same pixels; with an error drawn in words, the same picture; with
  ## `near`, no channel further apart than that many levels.
  if words: apart(asGraph, asApp) <= TextApart
  elif near > 0: within(asGraph, asApp, near)
  else: samePixels(asGraph, asApp)

proc shots(label: string, index: int, asGraph, asApp: Image) =
  ## `FRAMEOS_GRAPH_TO_APP_SHOTS=<dir>`: both pictures of a render that differ, for the eye.
  let dir = getEnv("FRAMEOS_GRAPH_TO_APP_SHOTS")
  if dir.len == 0: return
  createDir(dir)
  var name = ""
  for ch in label: name.add(if ch in {'a' .. 'z', 'A' .. 'Z', '0' .. '9'}: ch else: '_')
  asGraph.writeFile(dir / name & "-" & $index & "-graph.png")
  asApp.writeFile(dir / name & "-" & $index & "-app.png")

proc upload(scene: JsonNode, others: seq[JsonNode]) =
  ## The scene, and the scenes its scene nodes name.
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs($(%(@[scene] & others)), SceneFiles(kind: sfResident))):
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

proc letGo(scene: FrameScene) =
  ## As a host lets a scene go (single_scene_host.nim cleanupScene), its
  ## scenes first: the next run is the same scene id written the other way,
  ## and a UI this one drew would keep that one's taps.
  if scene.isNil or not (scene of InterpretedFrameScene): return
  let interpreted = InterpretedFrameScene(scene)
  for _, child in interpreted.sceneNodes: letGo(child)
  forgetSceneGraph(interpreted)

proc run(scene: JsonNode, config: FrameConfig, steps: JsonNode, others: seq[JsonNode] = @[]): Run =
  ## A scene from its start through the steps: each an event, a render's
  ## picture kept. `others`: the scenes it draws inside itself.
  upload(scene, others)
  # As a host does at a scene change (runner.nim): a photo's own palette and
  # the marks of the pictures a color profile graded are the scene before's.
  clearRenderPaletteOverride()
  clearGradedImages()
  another = 0
  filmed = 0
  pagesTaken = 0
  removeFile(cameraDir / "count")
  let store = LogStore()
  let instance = init(scene["id"].getStr().SceneId, config, storeLogger(store), %*{})
  for step in steps:
    let event = step["event"].getStr()
    var context = ExecutionContext(scene: instance, event: event,
      payload: (if step.hasKey("payload"): step["payload"].copy() else: %*{}),
      hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: 0.0)
    if event == "render" or event == "repaint":
      # `repaint`: a render of a scene that is not due (scene_rhythm.nim: a
      # split's panel nothing kept a copy of, a window uncovered).
      context.event = "render"
      instance.repainting = event == "repaint"
      result.images.add render(instance, context).copy()
      instance.repainting = false
      result.sleeps.add context.nextSleep
    elif event == "setSceneState":
      # What the dispatcher does with it (event_loop.nim): the state changes.
      for key, value in step["payload"]["state"]: instance.state[key] = value
    elif event == "write":
      # Files change under the scene: a picture a node's cache holds is then
      # not the one on disk.
      putFiles(step["files"])
    else:
      runEvent(instance, context)
    result.states.add instance.state.copy()
  letGo(instance)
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

proc photo(nth = 0): Image =
  ## `nth`: the picture a URL that answers another each time gave that time,
  ## its bands in another order with a white square that grows.
  result = newImage(100, 100)
  let bands = [rgba(230, 20, 20, 255), rgba(20, 200, 20, 255), rgba(20, 20, 230, 255)]
  for y in 0 ..< 100:
    let color = bands[((if y < 33: 0 elif y < 67: 1 else: 2) + nth) mod 3]
    for x in 0 ..< 100:
      result[x, y] = if x < nth * 12 and y < nth * 12: rgba(255, 255, 255, 255) else: color

proc web(url: string): tuple[code: int, body: string] {.nimcall, gcsafe.}

proc stubDownload(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  ## As a host answers (the photo at its own size) or as a device does
  ## (decoded into the target it was offered, under the fit asked for). What
  ## the test's web has no picture for fails here too: a download's error is
  ## a picture of words, and it is fitted like one.
  let answer = web(url)
  if answer.code != 200:
    raise newException(IOError, "HTTP " & $answer.code & ": " & answer.body)
  var nth = 0
  if "another" in url:
    inc another
    nth = another
  if target.isNil or not asDevice:
    return (photo(nth), "")
  # Every pixel the picture covers is written, whole, as a decoder writes
  # its rows: nothing of what the target held shows through at an edge (a
  # scaled draw would blend its edge pixels with it).
  let p = photo(nth)
  let (sx, sy) = (target.width / p.width, target.height / p.height)
  let (kx, ky) = case fit
    of fitStretch: (sx, sy)
    of fitContain: (min(sx, sy), min(sx, sy))
    else: (max(sx, sy), max(sx, sy))
  let (ox, oy) = ((p.width.float * kx - target.width.float) / 2, (p.height.float * ky - target.height.float) / 2)
  for y in 0 ..< target.height:
    let v = int(floor((y.float + 0.5 + oy) / ky))
    if v < 0 or v >= p.height: continue
    for x in 0 ..< target.width:
      let u = int(floor((x.float + 0.5 + ox) / kx))
      if u >= 0 and u < p.width: target[x, y] = p[u, v]
  (target, "")

# No request of a scene of the tree leaves the test: the web is this (the
# host client's seam, http_client.httpRequestSeam), for the graph's apps and
# the app's calls alike. A picture is the photo, as a PNG a host decodes.
var photoPng: string

proc web(url: string): tuple[code: int, body: string] {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    let path = url.split('?')[0].toLowerAscii()
    if path.endsWith(".ci_text_file") or path.endsWith(".txt"): return (200, "bananas are pineapple with a b")
    # A feed of lines, three of them items.
    if path.endsWith(".feed"): return (200, "list\nitem one\nnote\nitem two\nitem three\n")
    for kind in [".png", ".jpg", ".jpeg", ".webp", ".gif"]:
      if path.endsWith(kind): return (200, photoPng)
    (404, "nothing here")

# A snapshot node's camera: no ffmpeg runs and no network is asked. The
# graph's node gets its frame through the app's own seam, the app's
# frameos.videoFrame from an ffmpeg that is a script (FRAMEOS_FFMPEG), and
# both the same BMP: the photo, another each time from a camera whose host is
# named "another", none from one named "gone" (a node's command names its
# camera by its origin alone), and a picture of its own to a caller that
# waits seven seconds for it (so the seconds asked for show).
proc camera() =
  createDir(cameraDir)
  for nth in 0 .. 6:
    writeFile(cameraDir / ("frame-" & $nth & ".bmp"), encodeImage(photo(nth), BmpFormat))
  let script = cameraDir / "ffmpeg"
  writeFile(script, "#!/bin/sh\ndir='" & cameraDir & "'\ncase \"$*\" in\n" &
    "  *gone.camera.test*) echo 'Connection refused' >&2; exit 1 ;;\n" &
    "  *another.camera.test*) n=$(($(cat \"$dir/count\" 2>/dev/null || echo 0) + 1)); echo $n > \"$dir/count\"\n" &
    "    cat \"$dir/frame-$n.bmp\" ;;\n" &
    "  *'-timeout 7000000 '*) cat \"$dir/frame-5.bmp\" ;;\n" &
    "  *) cat \"$dir/frame-0.bmp\" ;;\nesac\n")
  setFilePermissions(script, {fpUserRead, fpUserWrite, fpUserExec})
  putEnv("FRAMEOS_FFMPEG", script)
  rtspSnapshotFfmpegRunHook = proc(command: string, timeoutMs: int): tuple[data: string, exitCode: int] =
    if "gone.camera.test" in command: return ("", 1)
    var nth = if timeoutMs == 7000: 5 else: 0
    if "another.camera.test" in command:
      inc filmed
      nth = filmed
    (readFile(cameraDir / ("frame-" & $nth & ".bmp")), 0)

# A screenshot node's browser: none runs. The browser app's own seams answer,
# for the node and for frameos.screenshot alike (which is that app's
# capture), with a page that shows what it was asked: as large as the
# capture's script says, a corner lit when the script keeps its session, and
# from a host named "another" a square that grows with every page taken. A
# browser asked for a host named "down" does not start.
proc browser() =
  chromiumRamProbeHook = proc(): int = ramKb
  chromiumEnsureSystemDependenciesHook = proc(self: browser_app.App) = discard
  chromiumEnsureVenvExistsHook = proc(self: browser_app.App): string = "/tmp/frameos-test-venv"
  chromiumEnsureBackgroundBrowserHook = proc(self: browser_app.App, width, height: int): bool =
    "down.page.test" notin self.appConfig.url
  chromiumCaptureHook = proc(self: browser_app.App, scriptFile, screenshotFile, blockedFile: string):
      tuple[output: string, exitCode: int] =
    let script = readFile(scriptFile)
    var width, height = 0
    for line in script.splitLines():
      if line.startsWith("page.set_viewport_size("):
        let size = parseJson(line[line.find('{') .. line.rfind('}')])
        width = size["width"].getInt()
        height = size["height"].getInt()
    var grown = 0
    if "another.page.test" in self.appConfig.url:
      inc pagesTaken
      grown = pagesTaken * 8
    let page = newImage(width, height)
    for y in 0 ..< height:
      for x in 0 ..< width:
        page[x, y] =
          if x < grown and y < grown: rgba(255, 255, 255, 255)
          elif x < 3 or y < 3 or x >= width - 3 or y >= height - 3: rgba(240, 200, 40, 255)
          else: rgba(uint8(40 + 200 * x div width), uint8(40 + 200 * y div height), 120, 255)
    if "context = browser.contexts[0] if browser.contexts" in script:
      for y in max(height - 12, 0) ..< height:
        for x in max(width - 12, 0) ..< width: page[x, y] = rgba(230, 30, 200, 255)
    page.writeFile(screenshotFile)
    writeFile(blockedFile, "")
    ("", 0)
  # As root the browser is refused until the panel's ceremony said yes (the
  # app's own test covers the refusal).
  if geteuid() == 0:
    persistAllowShellApps(true)

camera()
browser()

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
photoPng = encodeImage(photo(), PngFormat)
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

type Tally = object
  ## What a pass over the graphs found, by graph.
  compared, asText, asView, unsettled, differs, failing: seq[string]
  furthest: int

proc asBoard(on: bool, config: FrameConfig = nil, memory = 0) =
  ## The frame the graphs run on: a host with all the memory it asks for, or
  ## what a board with a color e-paper panel is and no host test was. The
  ## automatic fit on with a panel's palette (a picture is then changed where
  ## it is placed, so one placed twice, or over a rectangle that is not the
  ## graph's, shows), render memory for two pictures of the canvas, where a
  ## decode's budget is a third of what there is (a picture as large as the
  ## canvas, held to that, came out smaller and was stretched), and a photo
  ## decoded into the target it is offered
  ## (one that took a canvas nobody offered it showed as the wrong picture).
  ## A reTerminal E1002 showed all three where every host comparison was the
  ## same pixels (2026-12-09).
  asDevice = on
  contextDownloadIntoKept = on
  contextDownloadHook = if on: stubDownload else: nil
  if on:
    setFrameColorSettings(FrameColorSettings(autoFit: "on"))
    setAssetColorsPanelPalette(@[(25, 30, 33), (232, 232, 232), (239, 222, 68), (178, 19, 24), (33, 87, 186),
      (18, 95, 32)])
    # (No less than a megabyte: a small canvas is under every budget's floor,
    # and what is fetched for it has to fit beside it.)
    # (`memory`: a fixture's own, a board with no room to keep a picture.)
    availableRenderBytesOverride =
      if memory > 0: memory else: max(config.width * config.height * 8, 1024 * 1024)
  else:
    setFrameColorSettings(parseFrameColorSettings(nil))
    setAssetColorsPanelPalette(@[])
    availableRenderBytesOverride = 8 * 1024 * 1024
  refreshDecodeBudget()

let fixtures = parseJson(readFile("../docs/graph-to-app-fixtures.json"))

suite "docs/graph-to-app-fixtures.json":
  for given in fixtures["written"]:
    let name = given["name"].getStr()
    test name:
      let item = withFiles(given)
      defer: removeDir(filesRoot)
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
      # `permissions`: what the app asks for (a page is a browser run on the
      # frame: "shell"; a camera's still asks for nothing).
      if item.hasKey("permissions"):
        check parseJson(app["apps"]["scene"]["sources"]["config.json"].getStr()){"permissions"} == item["permissions"]
      ramKb = item{"ram"}.getInt(4_000_000)
      let config = testConfig(item["frame"]["width"].getInt(), item["frame"]["height"].getInt(),
        if item.hasKey("files"): filesRoot / "assets" else: "")
      # As a host, with a photo as a device decodes it too, and as a board
      # (asBoard: the fit, memory and a device's decodes together).
      let modes = if item{"photo"}.getBool(): @[0, 1, 2] else: @[0, 2]
      let text = item{"text"}.getBool()
      # `unlike`: the renders (from 1) whose two pictures are an error in
      # words that are not the same words (the graph's node had the decoder's
      # own line under its own), so how alike they look is how the lines
      # happen to wrap: a path in them is as long as the temp folder's name.
      var unlike: seq[int]
      for n in item{"unlike"}.getElems(): unlike.add n.getInt()
      let others = item{"with"}.getElems()
      var onHost: seq[Image]
      for mode in modes:
        let device = mode == 1
        if mode == 2: asBoard(true, config, item{"memory"}.getInt())
        else:
          asDevice = device
          contextDownloadIntoKept = device
          if item{"photo"}.getBool(): contextDownloadHook = stubDownload
        httpRequestSeam = web
        let asGraph = run(graph, config, item["steps"], others)
        # (A `write` step changed them.)
        if item.hasKey("files"): putFiles(item["files"])
        let asApp = run(app, config, item["steps"], others)
        if item.hasKey("files"): putFiles(item["files"])
        if mode == 0: onHost = asApp.images
        asBoard(false)
        httpRequestSeam = nil
        checkpoint ["as a host decodes", "as a device decodes", "as a board"][mode]
        if item{"fails"}.getBool():
          check errors(asGraph.log).len > 0
          check errors(asApp.log).len > 0
        else:
          check errors(asGraph.log) == newSeq[string]()
          check errors(asApp.log) == newSeq[string]()
        check asGraph.images.len == asApp.images.len
        for i in 0 ..< min(asGraph.images.len, asApp.images.len):
          checkpoint "render " & $(i + 1) & ": " & $differing(asGraph.images[i], asApp.images[i]).pixels &
            " pixels differ, tiles " & $apart(asGraph.images[i], asApp.images[i]) & " levels apart"
          # (`FRAMEOS_GRAPH_TO_APP_SHOTS_ALL=1`: those that are the same too.)
          if not samePixels(asGraph.images[i], asApp.images[i]) or getEnv("FRAMEOS_GRAPH_TO_APP_SHOTS_ALL").len > 0:
            shots(name & ["", " as a device", " as a board"][mode], i + 1, asGraph.images[i], asApp.images[i])
          # As a board, but for the cases that say why not (`board`: the fit
          # of a UI that waits, docs/graph-to-app.md "What differs"), and as a
          # device decodes but for those that say that (`device`).
          if i + 1 in unlike:
            # Each says it in words of its own: no picture it shows in another
            # render, and words on the same ground (an error that is not
            # drawn at all is the scene's background, or the picture before;
            # a board's fit moves the two grounds a few levels apart).
            for run in [asGraph, asApp]:
              for j in 0 ..< run.images.len:
                if j + 1 notin unlike: check not samePixels(run.images[i], run.images[j])
            let (ground, ours) = (asGraph.images[i][1, 1], asApp.images[i][1, 1])
            checkpoint "the ground under the words: " & $ground & " and " & $ours
            check abs(ground.r.int - ours.r.int) <= 16 and abs(ground.g.int - ours.g.int) <= 16 and
              abs(ground.b.int - ours.b.int) <= 16
          elif item{"pixels"}.getBool(true) and not (mode == 2 and item.hasKey("board")) and
              not (mode >= 1 and item.hasKey("device")):
            # `near`: a view over a picture reaches the draw as four numbers
            # of single precision from an app (frameos.placeImage's `part`),
            # of double from the graph's node: a row or a column's weight is
            # one 256th off where it fell on a step, a level a channel each way.
            check alike(asGraph.images[i], asApp.images[i], text, item{"near"}.getInt())
          elif mode == 1 and item.hasKey("device") and i < onHost.len:
            # Not its graph's picture there, on purpose ("What differs": each
            # room its own photo, where the graph placed the first room's in
            # the others). Held to its own as a host, which is its graph's: the
            # same picture, decoded at another size. (Not as a board, whose
            # fit moves every color.)
            checkpoint "its own picture as a host: tiles " & $apart(onHost[i], asApp.images[i]) & " levels apart"
            check apart(onHost[i], asApp.images[i]) <= TextApart
          # Text is held as a picture, and it must be there to hold.
          if text: check not samePixels(asGraph.images[i], newImage(asGraph.images[i].width, asGraph.images[i].height))
        # `round`: pictures dealt at random, so the two are not compared: each
        # shows every one once in that many renders, and again in the next.
        let round = item{"round"}.getInt()
        if round > 0:
          for run in [asGraph, asApp]:
            check run.images.len mod round == 0
            for i in 0 ..< run.images.len:
              for j in i + 1 ..< run.images.len:
                if i div round == j div round:
                  check not samePixels(run.images[i], run.images[j])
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

proc scenesOf(dir: string): Table[string, JsonNode] =
  ## Every scene of a folder under the names a scene node may call it: its
  ## id, and its file's name, which is how the e2e harness names its scenes.
  for path in sceneFiles(dir):
    let parsed = parseJson(readFile(path))
    for scene in (if parsed.kind == JArray: parsed.elems else: @[parsed]):
      if scene.kind != JObject: continue
      if scene{"id"}.getStr().len > 0: result[scene["id"].getStr()] = scene
      if parsed.kind == JObject: result[path.splitFile().name] = scene

proc family(scenes: Table[string, JsonNode], scene: JsonNode, into: var seq[JsonNode]) =
  ## The scenes a scene's scene nodes name, and theirs.
  for node in scene{"nodes"}.getElems():
    if node{"type"}.getStr() != "scene": continue
    let id = node{"data", "keyword"}.getStr()
    var have = not scenes.hasKey(id)
    for other in into:
      if other{"id"}.getStr() == id: have = true
    if have: continue
    var child = scenes[id].copy()
    child["id"] = %id
    into.add child
    family(scenes, child, into)

proc withWholePaths(graph: JsonNode, folder: string): JsonNode =
  ## The graph with the pictures its Local Image nodes name written whole. The
  ## scenes of e2e name theirs from the folder the harness runs in
  ## ("./assets/image.png"), which the node read from wherever the runtime was
  ## started and an app reads from the frame's assets folder (docs/graph-to-app.md
  ## "What differs"): whole, the two read the same file.
  result = graph
  for index, node in graph{"nodes"}.getElems():
    let path = node{"data", "config", "path"}
    if node{"data", "keyword"}.getStr() != "data/localImage" or path.isNil or path.kind != JString: continue
    if path.getStr().len == 0 or path.getStr().isAbsolute: continue
    if result == graph: result = graph.copy()
    result["nodes"][index]["data"]["config"]["path"] = %absolutePath(folder / path.getStr()).normalizedPath

suite "the graphs of e2e/scenes":
  test "every graph the converter writes draws what its program draws, on a host and as a board":
    var dirs = @["../e2e/scenes"]
    ramKb = 4_000_000 # the last case's may have been a frame with little memory
    let more = getEnv("FRAMEOS_GRAPH_TO_APP_SCENES")
    if more.len > 0: dirs.add more
    var refused: seq[string]
    var tallies: array[2, Tally]
    var graphs = 0
    var why = initCountTable[string]()
    # The scenes of the tree twice: as a host runs them, then as a board
    # (asBoard). A folder handed in is a report of the first alone.
    for pass in 0 .. 1:
      let board = pass == 1
      template tally: untyped = tallies[pass]
      for dir in (if board: dirs[0 .. 0] else: dirs):
        let scenes = scenesOf(dir)
        for path in sceneFiles(dir):
          let parsed = parseJson(readFile(path))
          for given in (if parsed.kind == JArray: parsed.elems else: @[parsed]):
            if given.kind != JObject or given{"nodes"}.isNil or given["nodes"].len == 0: continue
            if not board: inc graphs
            # The tree's own name their local pictures from e2e/.
            let graph = if dir == dirs[0]: withWholePaths(given, dir.parentDir) else: given
            var label = path.splitFile().name & (if parsed.kind == JArray: " / " & graph{"name"}.getStr() else: "")
            let answer = graphToApp(graph)
            if answer["scene"].kind != JObject:
              if board: continue
              refused.add label
              var kinds: seq[string]
              for problem in answer["problems"]:
                if problem["kind"].getStr() notin kinds: kinds.add problem["kind"].getStr()
              for kind in kinds: why.inc kind
              continue
            if board: label &= ", as a board"
            let frame = graph{"e2eFrame"}
            let config = if frame.isNil: testConfig(320, 480)
              else: testConfig(frame["width"].getInt(), frame["height"].getInt())
            var steps = %*[{"event": "render"}]
            for event in graph{"e2eEvents"}.getElems():
              if event.kind == JObject and event.hasKey("event"):
                steps.add %*{"event": event["event"], "payload": event{"payload"}}
                steps.add %*{"event": "render"}
            # The scenes of the tree run with no network: a picture one fetches
            # is the test's photo. A folder handed in runs as it is.
            let ours = dir == dirs[0]
            asBoard(board, config)
            httpRequestSeam = if ours: web else: nil
            var others: seq[JsonNode]
            family(scenes, graph, others)
            # The graph twice around the app: one that draws differently from
            # itself (the network, a clock no test pins) settles nothing.
            let first = run(graph, config, steps, others)
            let asApp = run(answer["scene"], config, steps, others)
            let second = run(graph, config, steps, others)
            var settled = first.images.len == second.images.len
            for i in 0 ..< min(first.images.len, second.images.len):
              if not samePixels(first.images[i], second.images[i]): settled = false
            if not settled:
              tally.unsettled.add label
              # One of the tree's that no longer settles has left the comparison: say so.
              if ours: check settled
              continue
            checkpoint label
            # One of the tree's that fails does so for its picture (a download
            # of nothing, drawn as its error): its app fails as it does.
            if ours: check (errors(asApp.log).len > 0) == (errors(first.log).len > 0)
            # An error drawn in words is the one picture not held by its pixels.
            let text = errors(first.log).len > 0
            var near = 0
            for node in graph{"nodes"}.getElems():
              if node{"data", "keyword"}.getStr() == "render/zoomPan": near = ViewApart
            var same = asApp.images.len == first.images.len and asApp.states == first.states
            var exact = true
            for i in 0 ..< min(asApp.images.len, first.images.len):
              if samePixels(asApp.images[i], first.images[i]): continue
              exact = false
              shots(label, i + 1, first.images[i], asApp.images[i])
              if text: tally.furthest = max(tally.furthest, apart(asApp.images[i], first.images[i]))
              if alike(asApp.images[i], first.images[i], text, near): continue
              same = false
              let d = differing(asApp.images[i], first.images[i])
              echo "  differs: ", label, ", render ", i + 1, ": ", d.pixels, " pixels, by ", d.levels,
                " levels at most, tiles ", apart(asApp.images[i], first.images[i]), " levels apart"
              for line in errors(asApp.log): echo "    ", line[0 ..< min(line.len, 300)]
            # In a folder handed in, a graph that fails (a key it has not got, a
            # server that is away) and its app that fails alike are no comparison.
            if not same: tally.differs.add label
            elif errors(first.log).len > 0 and not ours: tally.failing.add label
            elif exact: tally.compared.add label
            elif text: tally.asText.add label
            else: tally.asView.add label
            # The scenes of the tree are held exactly; a folder handed in is a report.
            if ours: check same
    asBoard(false)
    httpRequestSeam = nil
    why.sort()
    var reasons: seq[string]
    for kind, count in why: reasons.add kind & " " & $count
    let host = tallies[0]
    let board = tallies[1]
    echo "test_graph_to_app: ", graphs, " graphs: ", host.compared.len, " written as an app and the same pixels, ",
      host.asText.len, " written with an error drawn in words and the same picture (", host.asText.join(", "),
      "; tiles ", host.furthest, " levels apart at most, ", TextApart, " allowed), ",
      host.asView.len, " written with a view that moves over a picture and no channel more than ", ViewApart,
      " levels apart (", host.asView.join(", "), "), ",
      host.unsettled.len, " written and drew differently from themselves (", host.unsettled.join(", "), "), ",
      host.differs.len, " written and a different picture (", host.differs.join(", "), "), ",
      host.failing.len, " written and failing as their graph fails (", host.failing.join(", "), "), ",
      refused.len, " not written yet (by node: ", reasons.join(", "), ")"
    echo "test_graph_to_app: the tree's again as a board (the fit on, short of memory, photos decoded into their ",
      "targets): ", board.compared.len, " the same pixels, ", board.asText.len, " an error in words and the same ",
      "picture (tiles ", board.furthest, " levels apart at most), ", board.asView.len, " a view over a picture, ",
      board.unsettled.len, " unsettled, ",
      board.differs.len, " different (", board.differs.join(", "), ")"
    check host.compared.len >= 30
    # What a host holds a board does too.
    if more.len == 0:
      check board.compared.len == host.compared.len
      check board.asText.len == host.asText.len
      check board.asView.len == host.asView.len
    check board.differs.len == 0
