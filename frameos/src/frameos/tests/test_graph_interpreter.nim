## The graph interpreter (docs/graph-interpreter.md) beside the runtime it
## replaces: every graph of docs/graph-fixtures.json and of e2e/scenes runs on
## both, through the same steps, and is held to the same pixels, the same
## state after every step and the same sleep asked for. As a host, with a photo
## decoded as a device does, and as a board (`asBoard`).
##
## `FRAMEOS_GRAPH_SCENES=<dir>` adds a folder of scenes.json files to the second
## half, as a report; `FRAMEOS_GRAPH_SHOTS=<dir>` writes both pictures of every
## render that differs.

import std/[algorithm, base64, json, math, os, posix, sequtils, strutils, tables, unittest]
import pixie
import apps/data/rstpSnapshot/app as camera_app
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
# One zone on every machine: a scene that reads a time with none in it draws
# another picture in another.
proc tzset() {.importc, header: "<time.h>".}
putEnv("TZ", "UTC")
tzset()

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
# The same of a camera whose host is named "another".
var filmed = 0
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

proc alike(before, now: Image, words: bool, near = 0): bool =
  ## The same pixels; with an error drawn in words, the same picture; with
  ## `near`, no channel further apart than that many levels.
  if words: apart(before, now) <= TextApart
  elif near > 0: within(before, now, near)
  else: samePixels(before, now)

proc shots(label: string, index: int, before, now: Image) =
  ## `FRAMEOS_GRAPH_SHOTS=<dir>`: both pictures of a render that differ, for the eye.
  let dir = getEnv("FRAMEOS_GRAPH_SHOTS")
  if dir.len == 0: return
  createDir(dir)
  var name = ""
  for ch in label: name.add(if ch in {'a' .. 'z', 'A' .. 'Z', '0' .. '9'}: ch else: '_')
  before.writeFile(dir / name & "-" & $index & "-graph.png")
  now.writeFile(dir / name & "-" & $index & "-app.png")

proc upload(scene: JsonNode, others: seq[JsonNode]) =
  ## The scene, and the scenes its scene nodes name.
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs($(%(@[scene] & others)), SceneFiles(kind: sfResident))):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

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

proc run(scene: JsonNode, config: FrameConfig, steps: JsonNode, others: seq[JsonNode], interpreted: bool): Run =
  ## A scene from its start through the steps: each an event, a render's
  ## picture kept. `others`: the scenes it draws inside itself. `interpreted`:
  ## on the graph interpreter, else as a program.
  graphInterpreter = interpreted
  defer: graphInterpreter = false
  upload(scene, others)
  # As a host does at a scene change (runner.nim): a photo's own palette and
  # the marks of the pictures a color profile graded are the scene before's.
  clearRenderPaletteOverride()
  clearGradedImages()
  another = 0
  filmed = 0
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

camera()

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

# ---------------------------------------------------------------- what is held

const HeldPath = "src/frameos/tests/fixtures/graph-held.json"
  ## What every graph draws and leaves behind, on the interpreter, taken while
  ## it was held to the runtime before it: `FRAMEOS_GRAPH_RECORD=1` writes it.
  ## By graph, then by how it ran (`host`, `device`, `board`).
var recorded = newJObject()

proc seen(image: Image): string =
  ## A picture as the mean color of its 8x6 tiles, six hex digits a tile.
  for ty in 0 ..< 6:
    for tx in 0 ..< 8:
      let (x0, x1) = (tx * image.width div 8, max(tx * image.width div 8 + 1, (tx + 1) * image.width div 8))
      let (y0, y1) = (ty * image.height div 6, max(ty * image.height div 6 + 1, (ty + 1) * image.height div 6))
      var sum: array[3, int]
      for y in y0 ..< min(y1, image.height):
        for x in x0 ..< min(x1, image.width):
          let p = image.data[image.dataIndex(x, y)]
          sum[0] += p.r.int
          sum[1] += p.g.int
          sum[2] += p.b.int
      let count = max(1, (min(y1, image.height) - y0) * (min(x1, image.width) - x0))
      for channel in sum: result.add toHex(channel div count, 2).toLowerAscii()

proc holds(run: Run, pictures = true): JsonNode =
  ## `pictures`: not for pictures dealt at random, nor for words with the
  ## test's own folder in them.
  result = %*{"states": run.states, "sleeps": run.sleeps}
  if pictures:
    result["pictures"] = newJArray()
    for image in run.images: result["pictures"].add %seen(image)
  result = parseJson(($result).replace(filesRoot, "$ROOT"))

let fixtures = parseJson(readFile("../docs/graph-fixtures.json"))

suite "docs/graph-fixtures.json":
  for given in fixtures["graphs"]:
    let name = given["name"].getStr()
    test name:
      let item = withFiles(given)
      defer: removeDir(filesRoot)
      let graph = item["scene"]
      let config = testConfig(item["frame"]["width"].getInt(), item["frame"]["height"].getInt(),
        if item.hasKey("files"): filesRoot / "assets" else: "")
      # As a host, with a photo as a device decodes it too, and as a board
      # (asBoard: the fit, memory and a device's decodes together).
      let modes = if item{"photo"}.getBool(): @[0, 1, 2] else: @[0, 2]
      let others = item{"with"}.getElems()
      for mode in modes:
        if mode == 2: asBoard(true, config, item{"memory"}.getInt())
        else:
          asDevice = mode == 1
          contextDownloadIntoKept = mode == 1
          if item{"photo"}.getBool(): contextDownloadHook = stubDownload
        httpRequestSeam = web
        let before = run(graph, config, item["steps"], others, interpreted = false)
        # (A `write` step changed them.)
        if item.hasKey("files"): putFiles(item["files"])
        let now = run(graph, config, item["steps"], others, interpreted = true)
        if item.hasKey("files"): putFiles(item["files"])
        asBoard(false)
        httpRequestSeam = nil
        if not recorded.hasKey(name): recorded[name] = newJObject()
        recorded[name][["host", "device", "board"][mode]] = holds(now,
          item{"round"}.getInt() == 0 and not (item.hasKey("files") and errors(now.log).len > 0))
        checkpoint ["as a host decodes", "as a device decodes", "as a board"][mode]
        if item{"fails"}.getBool():
          check errors(before.log).len > 0
          check errors(now.log).len > 0
        else:
          check errors(before.log) == newSeq[string]()
          check errors(now.log) == newSeq[string]()
        check before.images.len == now.images.len
        let round = item{"round"}.getInt()
        # `unlike`: renders (from 1) that are an error in words, and not the same
        # words. `device`, `board`: why a board's picture is another, on purpose.
        var unlike: seq[int]
        for n in item{"unlike"}.getElems(): unlike.add n.getInt()
        for i in 0 ..< min(before.images.len, now.images.len):
          let d = differing(before.images[i], now.images[i])
          checkpoint "render " & $(i + 1) & ": " & $d.pixels & " pixels differ by " & $d.levels &
            " levels at most, tiles " & $apart(before.images[i], now.images[i]) & " levels apart"
          if d.pixels != 0 and round == 0:
            shots(name & ["", " as a device", " as a board"][mode], i + 1, before.images[i], now.images[i])
          if i + 1 in unlike:
            for j in 0 ..< now.images.len:
              if j + 1 notin unlike: check not samePixels(now.images[i], now.images[j])
          elif round == 0 and not (mode >= 1 and item.hasKey("device")) and not (mode == 2 and item.hasKey("board")):
            check alike(before.images[i], now.images[i], false, item{"near"}.getInt())
        if round > 0:
          for run in [before, now]:
            check run.images.len mod round == 0
            for i in 0 ..< run.images.len:
              for j in i + 1 ..< run.images.len:
                if i div round == j div round:
                  check not samePixels(run.images[i], run.images[j])
        check before.states == now.states
        check before.sleeps == now.sleeps

suite "a code node's log":
  test "a code node set to log its output says what it gave, and one that is not says nothing":
    let graph = %*{"id": "tests/graph/logs", "name": "logs",
      "fields": [{"name": "count", "type": "integer", "value": "3"}],
      "nodes": [{"id": "r", "type": "event", "data": {"keyword": "render"}},
        {"id": "t", "type": "app", "data": {"keyword": "render/text", "config": {}}},
        {"id": "loud", "type": "code", "data": {"codeJS": "({ twice: quiet * 2 })", "logOutput": true,
          "codeArgs": [{"name": "quiet", "type": "integer"}], "codeOutputs": [{"name": "value", "type": "json"}]}},
        {"id": "quiet", "type": "code", "data": {"codeJS": "state.count + 1", "codeArgs": [],
          "codeOutputs": [{"name": "value", "type": "integer"}]}}],
      "edges": [{"id": "1", "source": "r", "sourceHandle": "next", "target": "t", "targetHandle": "prev"},
        {"id": "2", "source": "loud", "sourceHandle": "fieldOutput", "target": "t", "targetHandle": "fieldInput/text"},
        {"id": "3", "source": "quiet", "sourceHandle": "fieldOutput", "target": "loud", "targetHandle": "codeField/quiet"}]}
    let now = run(graph, testConfig(64, 48), %*[{"event": "render"}], @[], interpreted = true)
    let said = now.log.filterIt(it{"event"}.getStr() == "codeNode:output")
    check said.len == 1
    check said[0]{"value"} == %*{"twice": 8}
    check said[0]{"sceneId"}.getStr() == "tests/graph/logs"

suite "the stack under a render":
  test "a scene's app stands on few functions, in a split in a scene too":
    # A board's render task has 27 KB of stack for a layout, a split in it, the
    # scene in its cell and that scene's app (docs/esp32-memory.md "Where
    # JavaScript stops"), and every JavaScript function between them takes of
    # it: two interpreters on top of each other were a stack overflow on a
    # SenseCAP (2026-12-16).
    const app = "export function get(app) {\n  frameos.setState('depth', new Error('here').stack.trim().split('\\n').length)\n" &
      "  return frameos.svg('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"8\" height=\"8\"/>')\n}\n"
    let cached = %*{"enabled": true, "durationEnabled": true, "duration": "60"}
    let inner = %*{"id": "tests/stack/inner", "name": "inner",
      "fields": [{"name": "depth", "type": "integer", "value": "0"}],
      "apps": {"deep": {"sources": {"app.ts": app, "config.json": $(%*{"name": "Deep", "category": "data",
        "fields": [{"name": "text", "type": "string", "value": ""}], "output": [{"name": "image", "type": "image"}]})}}},
      "nodes": [{"id": "r", "type": "event", "data": {"keyword": "render"}},
        {"id": "i", "type": "app", "data": {"keyword": "render/image", "config": {}}},
        {"id": "a", "type": "app", "data": {"keyword": "deep", "config": {}, "cache": cached}}],
      "edges": [{"id": "1", "source": "r", "sourceHandle": "next", "target": "i", "targetHandle": "prev"},
        {"id": "2", "source": "a", "sourceHandle": "fieldOutput", "target": "i", "targetHandle": "fieldInput/image"}]}
    let outer = %*{"id": "tests/stack/outer", "name": "outer",
      "nodes": [{"id": "r", "type": "event", "data": {"keyword": "render"}},
        {"id": "s", "type": "app", "data": {"keyword": "render/split", "config": {"columns": "2"}}},
        {"id": "c", "type": "scene", "data": {"keyword": "tests/stack/inner", "config": {}}}],
      "edges": [{"id": "1", "source": "r", "sourceHandle": "next", "target": "s", "targetHandle": "prev"},
        {"id": "2", "source": "s", "sourceHandle": "field/render_functions[1][1]", "target": "c", "targetHandle": "prev"}]}
    proc depth(scene: FrameScene): int =
      for _, child in InterpretedFrameScene(scene).sceneNodes: return child.state{"depth"}.getInt()
      scene.state{"depth"}.getInt()
    graphInterpreter = true
    defer: graphInterpreter = false
    for (scene, others) in [(inner, newSeq[JsonNode]()), (outer, @[inner])]:
      upload(scene, others)
      let config = testConfig(64, 48)
      let instance = init(scene["id"].getStr().SceneId, config, storeLogger(LogStore()), %*{})
      discard render(instance, ExecutionContext(scene: instance, event: "render", payload: %*{}, hasImage: false,
        loopIndex: 0, loopKey: "."))
      checkpoint scene["name"].getStr() & ": " & $depth(instance)
      check depth(instance) in 1 .. 13
      letGo(instance)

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
  test "every graph draws on the interpreter what it drew as a program, on a host and as a board":
    var dirs = @["../e2e/scenes"]
    let more = getEnv("FRAMEOS_GRAPH_SCENES")
    if more.len > 0: dirs.add more
    var tallies: array[2, Tally]
    var graphs = 0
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
            let first = run(graph, config, steps, others, interpreted = false)
            let now = run(graph, config, steps, others, interpreted = true)
            let second = run(graph, config, steps, others, interpreted = false)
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
            if ours: check (errors(now.log).len > 0) == (errors(first.log).len > 0)
            # An error drawn in words is the one picture not held by its pixels.
            let text = errors(first.log).len > 0
            var near = 0
            for node in graph{"nodes"}.getElems():
              if node{"data", "keyword"}.getStr() == "render/zoomPan": near = ViewApart
            var same = now.images.len == first.images.len and now.states == first.states
            var exact = true
            for i in 0 ..< min(now.images.len, first.images.len):
              if samePixels(now.images[i], first.images[i]): continue
              exact = false
              shots(label, i + 1, first.images[i], now.images[i])
              if text: tally.furthest = max(tally.furthest, apart(now.images[i], first.images[i]))
              if alike(now.images[i], first.images[i], text, near): continue
              same = false
              let d = differing(now.images[i], first.images[i])
              echo "  differs: ", label, ", render ", i + 1, ": ", d.pixels, " pixels, by ", d.levels,
                " levels at most, tiles ", apart(now.images[i], first.images[i]), " levels apart"
              for line in errors(now.log): echo "    ", line[0 ..< min(line.len, 300)]
            # In a folder handed in, a graph that fails (a key it has not got, a
            # server that is away) and its app that fails alike are no comparison.
            if not same: tally.differs.add label
            elif errors(first.log).len > 0 and not ours: tally.failing.add label
            elif exact: tally.compared.add label
            elif text: tally.asText.add label
            else: tally.asView.add label
            if ours:
              let key = "e2e: " & label.replace(", as a board")
              if not recorded.hasKey(key): recorded[key] = newJObject()
              recorded[key][if board: "board" else: "host"] = holds(now)
            # The scenes of the tree are held exactly; a folder handed in is a report.
            if ours: check same
    asBoard(false)
    httpRequestSeam = nil
    let host = tallies[0]
    let board = tallies[1]
    for (what, tally) in [("as a host", host), ("as a board", board)]:
      echo "test_graph_interpreter: ", graphs, " graphs ", what, ": ", tally.compared.len, " the same pixels, ",
        tally.asText.len, " an error in words and the same picture (", tally.asText.join(", "), "; tiles ", tally.furthest,
        " levels apart at most), ", tally.asView.len, " a view no channel more than ", ViewApart, " levels apart (",
        tally.asView.join(", "), "), ", tally.unsettled.len, " drew differently from themselves (",
        tally.unsettled.join(", "), "), ", tally.differs.len, " different (", tally.differs.join(", "), "), ",
        tally.failing.len, " failing in both (", tally.failing.join(", "), ")"
    check host.compared.len >= 30
    check board.differs.len == 0

if getEnv("FRAMEOS_GRAPH_RECORD") == "1":
  # One line a graph: a change to one is one line of a diff.
  var lines: seq[string]
  for name, held in recorded: lines.add escapeJson(name) & ":" & $held
  writeFile(HeldPath, "{" & lines.join(",\n") & "}\n")
