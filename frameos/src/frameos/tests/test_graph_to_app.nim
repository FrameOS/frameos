## A scene's node graph written as one app (docs/graph-to-app.md): the
## converter is frontend/src/utils/sceneGraphToApp.ts, one file for every
## place a scene is saved, and here it runs in the frame's own QuickJS, as an
## app. No runtime runs a graph any more, so there is no program to hold the
## app to. What is held instead:
## - docs/graph-to-app-fixtures.json (a graph for every kind of node the
##   converter writes, with the events it is sent): each is written with no
##   problem, its app runs every step with no error, as a host, as a device
##   decodes and as a board with a color e-paper panel (`asBoard`), and holds
##   the state, asks the sleep and draws the picture
##   docs/graph-to-app-held.json records. That record was made from the apps
##   on 2026-12-09, the day this suite last ran each graph on its program
##   beside its app and found the two the same (pixels, state, sleep). A
##   picture is recorded as the mean color of its 8x6 tiles (`seen`) and held
##   to a few levels: a guard against a picture that went wrong (a line of
##   text gone, a photo in another place, a blend that is another), not a
##   measure of the same pixels. `FRAMEOS_GRAPH_TO_APP_RECORD=1` writes it
##   again: only after a change to a case, and after reading what changed.
## - every graph of e2e/scenes: written or refused by node, the written ones
##   run as a host and as a board, and the ones that log an error are the
##   ones that did as graphs (`Failing`). Their pixels are the e2e harness's
##   (e2e/snapshots), which renders the same graphs through the same
##   converter.
## What it cannot write it refuses, by node.
##
## `FRAMEOS_GRAPH_TO_APP_SCENES=<dir>` adds a folder of scenes.json files to
## the second half (the sample graphs of an older checkout, say), as a report.

import std/[algorithm, base64, json, math, options, os, strutils, tables, unittest]
import pixie
import ../channels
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
let cameraDir = getTempDir() / ("frameos-graph-to-app-camera-" & $getCurrentProcessId())

proc samePixels(a, b: Image): bool =
  if a.width != b.width or a.height != b.height: return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a.data[a.dataIndex(x, y)] != b.data[b.dataIndex(x, y)]: return false
  true

const TextApart = 20
  ## A photo a device decodes at another size than a host is the same
  ## picture and not the same pixels: every 32-pixel tile's mean color within
  ## this many levels.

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

# ---------------------------------------------------------------- a run

type Run = object
  images: seq[Image]   ## one per render step
  states: seq[JsonNode] ## the scene's state after every step
  sleeps: seq[float]   ## what each render asked to sleep
  named: seq[bool]     ## whether a render logged an error that names the test's own folder
  log: seq[JsonNode]

proc letGo(scene: FrameScene) =
  ## As a host lets a scene go (single_scene_host.nim cleanupScene), its
  ## scenes first: the next run is the same scene id again, and a UI this
  ## one drew would keep that one's taps.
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
  removeFile(cameraDir / "count")
  let store = LogStore()
  # What the scene sends itself: a setSceneState is its state changed, as the
  # dispatcher does it (a dispatch node's, a `frameos.dispatch`).
  var sent: seq[JsonNode]
  localEventSink = proc (scene: Option[SceneId], event: string, payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
    {.cast(gcsafe).}:
      if event == "setSceneState" and not payload.isNil:
        sent.add payload.copy()
  defer: localEventSink = nil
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
      let logged = store.entries.len
      result.images.add render(instance, context).copy()
      instance.repainting = false
      result.sleeps.add context.nextSleep
      # An error drawn in words that names a file names this process's
      # folder: such a picture is another at every run of the test.
      var named = false
      for i in logged ..< store.entries.len:
        let entry = store.entries[i]
        if ("error" in entry{"event"}.getStr().toLowerAscii() or entry.hasKey("error")) and filesRoot in $entry:
          named = true
      result.named.add named
    elif event == "setSceneState":
      # What the dispatcher does with it (event_loop.nim): the state changes.
      for key, value in step["payload"]["state"]: instance.state[key] = value
    elif event == "write":
      # Files change under the scene: a picture a node's cache holds is then
      # not the one on disk.
      putFiles(step["files"])
    else:
      runEvent(instance, context)
    for payload in sent:
      if payload{"state"} != nil and payload["state"].kind == JObject:
        for key, value in payload["state"]: instance.state[key] = value
    sent.setLen(0)
    result.states.add instance.state.copy()
  letGo(instance)
  result.log = store.entries

proc errors(log: seq[JsonNode]): seq[string] =
  for entry in log:
    let event = entry{"event"}.getStr()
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

# A snapshot node's camera: no ffmpeg runs and no network is asked. The app's
# frameos.videoFrame gets its frame from an ffmpeg that is a script
# (FRAMEOS_FFMPEG): the photo, another each time from a camera whose host is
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

camera()

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
photoPng = encodeImage(photo(), PngFormat)
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

proc asBoard(on: bool, config: FrameConfig = nil, memory = 0) =
  ## The frame the apps run on: a host with all the memory it asks for, or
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

const HeldPath = "../docs/graph-to-app-held.json"
let recording = getEnv("FRAMEOS_GRAPH_TO_APP_RECORD").len > 0
let held = if fileExists(HeldPath): parseJson(readFile(HeldPath)){"held"} else: newJObject()
var recorded = newJObject()

const
  SeenAcross = 8
  SeenDown = 6
  SeenApart = 4
    ## How far a tile's mean color may be from the record's, in levels: the
    ## same code on another machine's floats is a level or two; a line of
    ## text that is gone, a picture placed elsewhere or blended another way
    ## is far more in some tile.

proc seen(image: Image): string =
  ## A picture as the record keeps it: the mean color of each of its 8x6
  ## tiles, six hex digits a tile, row by row.
  for ty in 0 ..< SeenDown:
    let y0 = ty * image.height div SeenDown
    let y1 = max(y0 + 1, (ty + 1) * image.height div SeenDown)
    for tx in 0 ..< SeenAcross:
      let x0 = tx * image.width div SeenAcross
      let x1 = max(x0 + 1, (tx + 1) * image.width div SeenAcross)
      var sum: array[3, int]
      var count = 0
      for y in y0 ..< min(y1, image.height):
        for x in x0 ..< min(x1, image.width):
          let p = image.data[image.dataIndex(x, y)]
          sum[0] += p.r.int
          sum[1] += p.g.int
          sum[2] += p.b.int
          inc count
      for channel in sum: result.add toHex(channel div max(count, 1), 2)

proc seenApart(a, b: string): int =
  ## The most a tile's channel differs between two recorded pictures.
  if a.len != b.len or a.len mod 2 != 0: return 255
  for i in countup(0, a.len - 2, 2):
    result = max(result, abs(parseHexInt(a[i .. i + 1]) - parseHexInt(b[i .. i + 1])))

proc holding(run: Run, pictures: bool): JsonNode =
  ## The state after every step, the sleep every render asked for and, with
  ## `pictures`, every render's picture as `seen` keeps it; the test's own
  ## folder (named by this process) written as it is in the fixtures.
  var states = newJArray()
  for state in run.states: states.add state
  var sleeps = newJArray()
  for sleep in run.sleeps: sleeps.add %sleep
  result = parseJson(($(%*{"states": states, "sleeps": sleeps}))
    .replace(escapeJson(filesRoot / "assets")[1 .. ^2], "$ASSETS")
    .replace(escapeJson(filesRoot / "files")[1 .. ^2], "$FILES"))
  if pictures:
    var all = newJArray()
    for i, image in run.images:
      # ("": a picture with this run's own folder written on it.)
      all.add %(if run.named[i]: "" else: seen(image))
    result["pictures"] = all

proc notHeld(now, want: JsonNode): string =
  ## What of `now` is not what the record holds, or "".
  if now{"states"} != want{"states"}: return "the state after a step"
  if now{"sleeps"} != want{"sleeps"}: return "the sleep a render asks for"
  let a = now{"pictures"}.getElems()
  let b = want{"pictures"}.getElems()
  if a.len != b.len: return $a.len & " pictures where the record has " & $b.len
  for i in 0 ..< a.len:
    if a[i].getStr() == "" and b[i].getStr() == "": continue
    let off = seenApart(a[i].getStr(), b[i].getStr())
    if off > SeenApart: return "render " & $(i + 1) & "'s picture: a tile " & $off & " levels from the record's"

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
      # A scene that is one app: no nodes, its app one of its own. A graph
      # that is exactly the three nodes such a scene stands for is that scene,
      # its app as it was (docs/graph-to-app.md "A graph that is one app").
      check not app.hasKey("nodes")
      let key = app["app"].getStr()
      if key != "scene":
        check graph["nodes"].len == 3
        check app["apps"].len == 1
        check app["apps"][key] == graph["apps"][key]
      else:
        check app["apps"]["scene"]["sources"].hasKey("config.json")
      check app["id"] == graph["id"]
      check app{"fields"} == graph{"fields"}
      check app{"settings"} == graph{"settings"}
      # `permissions`: what the app asks for (a camera's still asks for
      # nothing).
      if item.hasKey("permissions"):
        check parseJson(app["apps"]["scene"]["sources"]["config.json"].getStr()){"permissions"} == item["permissions"]
      let config = testConfig(item["frame"]["width"].getInt(), item["frame"]["height"].getInt(),
        if item.hasKey("files"): filesRoot / "assets" else: "")
      # As a host, with a photo as a device decodes it too, and as a board
      # (asBoard: the fit, memory and a device's decodes together).
      let modes = if item{"photo"}.getBool(): @[0, 1, 2] else: @[0, 2]
      let text = item{"text"}.getBool()
      # `unlike`: the renders (from 1) that are an error in words.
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
        let asApp = run(app, config, item["steps"], others)
        # (A `write` step changed them.)
        if item.hasKey("files"): putFiles(item["files"])
        if mode == 0: onHost = asApp.images
        asBoard(false)
        httpRequestSeam = nil
        checkpoint ["as a host decodes", "as a device decodes", "as a board"][mode]
        if item{"fails"}.getBool():
          check errors(asApp.log).len > 0
        else:
          check errors(asApp.log) == newSeq[string]()
        var renders = 0
        for step in item["steps"]:
          if step["event"].getStr() in ["render", "repaint"]: inc renders
        check asApp.images.len == renders
        for i in 0 ..< asApp.images.len:
          if i + 1 in unlike:
            # An error said in words: no picture the scene shows in another render.
            for j in 0 ..< asApp.images.len:
              if j + 1 notin unlike: check not samePixels(asApp.images[i], asApp.images[j])
          elif mode == 1 and item.hasKey("device") and i < onHost.len:
            # Each room its own photo, where a host places one picture
            # ("What differs"): held to its own as a host, the same picture
            # decoded at another size. (Not as a board, whose fit moves every
            # color.)
            checkpoint "its own picture as a host: tiles " & $apart(onHost[i], asApp.images[i]) & " levels apart"
            check apart(onHost[i], asApp.images[i]) <= TextApart
          # Text is held as a picture, and it must be there to hold.
          if text: check not samePixels(asApp.images[i], newImage(asApp.images[i].width, asApp.images[i].height))
        # `round`: pictures dealt at random: every one once in that many
        # renders, and again in the next.
        let round = item{"round"}.getInt()
        if round > 0:
          check asApp.images.len mod round == 0
          for i in 0 ..< asApp.images.len:
            for j in i + 1 ..< asApp.images.len:
              if i div round == j div round:
                check not samePixels(asApp.images[i], asApp.images[j])
        # What it holds after every step, the sleep every render asks and
        # the pictures it draws: the record's, which is its graph's (the
        # head of this file). Pictures dealt at random are in no record.
        let now = holding(asApp, pictures = round == 0)
        let key = ["host", "device", "board"][mode]
        if recording:
          if not recorded.hasKey(name): recorded[name] = newJObject()
          # (A device and a board are written only where they are not a host's.)
          if mode == 0 or now != recorded[name]["host"]: recorded[name][key] = now
        else:
          let want = if held{name, key}.isNil: held{name, "host"} else: held{name, key}
          check not want.isNil
          if not want.isNil:
            checkpoint "holds " & $now
            check notHeld(now, want) == ""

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

if recording:
  # After the fixtures ran (a suite's tests run where they stand).
  writeFile(HeldPath, pretty(%*{
    "comment": "What the app written from each `written` graph of docs/graph-to-app-fixtures.json holds: the " &
      "scene's state after every step, the sleep every render asks for and every render's picture (the mean " &
      "color of its 8x6 tiles, six hex digits a tile, row by row; held to a few levels; none for pictures dealt " &
      "at random, and \"\" for one with the test's own folder written on it), as a host (`host`), and as a " &
      "device decodes (`device`) or as a board (`board`) where that is " &
      "not the host's. Recorded from the apps on " &
      "2026-12-09, when frameos/src/frameos/tests/test_graph_to_app.nim last ran every graph on its program " &
      "beside its app and held the two to the same pixels, state and sleep; no runtime runs a graph since. The " &
      "test replays it. FRAMEOS_GRAPH_TO_APP_RECORD=1 writes it again: after a change to a case, read what " &
      "changed here before committing it.",
    "held": recorded}) & "\n")
  echo "test_graph_to_app: recorded what ", recorded.len, " apps hold in ", HeldPath

const Failing = ["dataDownloadImage", "dataDownloadUrl", "dataNewImage"]
  ## The graphs of e2e/scenes whose app logs an error, as their graphs did
  ## (a download of nothing, drawn as its error): as a host and as a board.

suite "the graphs of e2e/scenes":
  test "every graph is written or refused by node, and its app runs on a host and as a board":
    var dirs = @["../e2e/scenes"]
    let more = getEnv("FRAMEOS_GRAPH_TO_APP_SCENES")
    if more.len > 0: dirs.add more
    var refused: seq[string]
    var ran, failing: array[2, seq[string]]
    var handedIn, handedInFailing: seq[string]
    var graphs = 0
    var why = initCountTable[string]()
    # The scenes of the tree twice: as a host runs them, then as a board
    # (asBoard). A folder handed in is a report of the first alone.
    for pass in 0 .. 1:
      let board = pass == 1
      for dir in (if board: dirs[0 .. 0] else: dirs):
        let scenes = scenesOf(dir)
        for path in sceneFiles(dir):
          let parsed = parseJson(readFile(path))
          for given in (if parsed.kind == JArray: parsed.elems else: @[parsed]):
            if given.kind != JObject or given{"nodes"}.isNil or given["nodes"].len == 0: continue
            if not board: inc graphs
            # The tree's own name their local pictures from e2e/.
            let graph = if dir == dirs[0]: withWholePaths(given, dir.parentDir) else: given
            let label = path.splitFile().name & (if parsed.kind == JArray: " / " & graph{"name"}.getStr() else: "")
            let answer = graphToApp(graph)
            if answer["scene"].kind != JObject:
              if board: continue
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
            # is the test's photo. A folder handed in runs as it is.
            let ours = dir == dirs[0]
            asBoard(board, config)
            httpRequestSeam = if ours: web else: nil
            var others: seq[JsonNode]
            family(scenes, graph, others)
            checkpoint label & (if board: ", as a board" else: "")
            let asApp = run(answer["scene"], config, steps, others)
            check asApp.images.len == (steps.len + 1) div 2
            if ours:
              ran[pass].add label
              if errors(asApp.log).len > 0: failing[pass].add label
            else:
              handedIn.add label
              if errors(asApp.log).len > 0: handedInFailing.add label
    asBoard(false)
    httpRequestSeam = nil
    why.sort()
    var reasons: seq[string]
    for kind, count in why: reasons.add kind & " " & $count
    echo "test_graph_to_app: ", graphs, " graphs: ", ran[0].len, " of the tree written as an app and run, as a ",
      "host and as a board (the fit on, short of memory, photos decoded into their targets), ",
      failing[0].len, " of them logging an error as their graphs did (", failing[0].join(", "), "); ",
      refused.len, " not written (by node: ", reasons.join(", "), ")"
    if more.len > 0:
      echo "test_graph_to_app: of ", more, ": ", handedIn.len, " written and run, ", handedInFailing.len,
        " logging an error (", handedInFailing.join(", "), ")"
    check ran[0].len >= 30
    check ran[1] == ran[0]
    check sorted(failing[0]) == sorted(@Failing)
    check sorted(failing[1]) == sorted(@Failing)

suite "an app that several nodes run":
  test "is written once, and draws what a module a node does":
    # Two cells of a split, each a node of one app with a config of its own:
    # one module for both, and the same graph with the second node's app
    # under a key of its own (two modules, as each node of the graph had)
    # draws the same pixels.
    let bar = fixtures["written"][0]["scene"]["apps"]["bar"]
    proc panels(second: string): JsonNode =
      %*{"id": "panels-" & second, "name": "Panels", "fields": [], "settings": {"backgroundColor": "#000000"},
         "apps": {"bar": bar, "bar2": bar},
         "nodes": [
           {"id": "render", "type": "event", "data": {"keyword": "render"}},
           {"id": "split", "type": "app", "data": {"keyword": "render/split", "config": {"columns": "2", "gap": "4"}}},
           {"id": "left", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}},
           {"id": "right", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}},
           {"id": "a", "type": "app", "data": {"keyword": "bar", "config": {"width": "12", "color": "#ff0000"}}},
           {"id": "b", "type": "app", "data": {"keyword": second, "config": {"width": "40", "color": "#00ff00"}}}],
         "edges": [
           {"id": "e1", "source": "render", "target": "split", "sourceHandle": "next", "targetHandle": "prev"},
           {"id": "e2", "source": "split", "target": "left", "sourceHandle": "field/render_functions[1][1]",
            "targetHandle": "prev"},
           {"id": "e3", "source": "split", "target": "right", "sourceHandle": "field/render_functions[1][2]",
            "targetHandle": "prev"},
           {"id": "e4", "source": "a", "target": "left", "sourceHandle": "fieldOutput", "targetHandle": "fieldInput/image"},
           {"id": "e5", "source": "b", "target": "right", "sourceHandle": "fieldOutput", "targetHandle": "fieldInput/image"}]}
    let once = graphToApp(panels("bar"))["scene"]
    let twice = graphToApp(panels("bar2"))["scene"]
    var modules: seq[string]
    for name, _ in once["apps"]["scene"]["sources"]:
      if name.startsWith("apps/"): modules.add name
    check modules == @["apps/bar/app.ts"]
    check twice["apps"]["scene"]["sources"].hasKey("apps/bar2/app.ts")
    let steps = %*[{"event": "render"}, {"event": "render"}]
    let config = testConfig(200, 60)
    let a = run(once, config, steps)
    let b = run(twice, config, steps)
    check errors(a.log).len == 0
    check errors(b.log).len == 0
    check a.images.len == 2
    for i in 0 ..< a.images.len:
      check samePixels(a.images[i], b.images[i])
    # Both cells drew: the left bar is red, the right one green.
    check a.images[0][10, 30] == rgba(255, 0, 0, 255)
    check a.images[0][110, 30] == rgba(0, 255, 0, 255)

suite "a folder's pictures at random":
  test "a frame that starts anew at each one goes on in its round":
    # A board that deep sleeps between pictures has the scene's state alone:
    # every picture once a round still, and no round opens with the picture
    # just shown (data/localImage's rounds, the same numbers in the state key).
    var item: JsonNode
    for other in fixtures["written"]:
      if other["name"].getStr() == "a folder's pictures at random: every one once a round": item = withFiles(other)
    defer: removeDir(filesRoot)
    check not item.isNil
    let graph = item["scene"].copy()
    for node in graph["nodes"]:
      if node["data"]{"keyword"}.getStr() == "data/localImage":
        node["data"]["config"]["counterStateKey"] = %"counter"
        node["data"]["config"]["metadataStateKey"] = %"photo"
    graph["fields"] = %*[{"name": "counter", "type": "integer", "value": 0}]
    let app = graphToApp(graph)["scene"]
    var
      counter = %0
      before = ""
    for round in 1 .. 4:
      var seen: seq[string]
      for index in 0 ..< 4:
        app["fields"][0]["value"] = counter
        let woken = run(app, testConfig(120, 80, filesRoot / "assets"), %*[{"event": "render"}])
        check errors(woken.log) == newSeq[string]()
        let photo = woken.states[^1]["photo"]
        let name = photo["filename"].getStr()
        check name notin seen
        check name != before
        check photo["index"].getInt() == index
        check photo["total"].getInt() == 4
        seen.add name
        before = name
        counter = woken.states[^1]["counter"]
        # A seed and a key: more than an ESP32's int holds.
        check counter.getBiggestInt() > int64(high(int32))
