## The graph interpreter (docs/graph-interpreter.md): every graph of
## docs/graph-fixtures.json and of e2e/scenes runs through its steps and is
## held to what it drew, the state it left after every step and the sleep it
## asked for (fixtures/graph-held.json). That record was taken on 2026-12-16,
## when every graph ran on the interpreter and on the runtime before it (a
## compiled program over Nim apps) and drew the same pixels on both. As a
## host, with a photo decoded as a device does, and as a board (`asBoard`).
##
## `FRAMEOS_GRAPH_RECORD=1` writes the record again: after a change that is
## meant to change a picture, read what changed in it before committing it.
## `FRAMEOS_GRAPH_SHOTS=<dir>` writes every picture that is not the one held.

import std/[algorithm, base64, json, math, os, posix, sequtils, strutils, tables, unittest]
import pixie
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

proc shots(label: string, index: int, now: Image) =
  ## `FRAMEOS_GRAPH_SHOTS=<dir>`: a picture that is not the one held, for the eye.
  let dir = getEnv("FRAMEOS_GRAPH_SHOTS")
  if dir.len == 0: return
  createDir(dir)
  var name = ""
  for ch in label: name.add(if ch in {'a' .. 'z', 'A' .. 'Z', '0' .. '9'}: ch else: '_')
  now.writeFile(dir / name & "-" & $index & ".png")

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

proc run(scene: JsonNode, config: FrameConfig, steps: JsonNode, others: seq[JsonNode], between: proc() = nil): Run =
  ## A scene from its start through the steps: each an event, a render's
  ## picture kept. `others`: the scenes it draws inside itself. `between`:
  ## what the host does after each.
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
    if between != nil: between()
  letGo(instance)
  result.log = store.entries

proc errors(log: seq[JsonNode]): seq[string] =
  for entry in log:
    let event = entry{"event"}.getStr()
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
camera()

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
photoPng = encodeImage(photo(), PngFormat)
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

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
  ## What every graph draws and leaves behind, by graph, then by how it ran
  ## (`host`, `device`, `board`).
let held = parseJson(readFile(HeldPath))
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

proc apart(a, b: string): int =
  ## The most a channel of a tile differs between two pictures as `seen` has them.
  if a.len != b.len: return 255
  for i in countup(0, a.len - 2, 2):
    result = max(result, abs(parseHexInt(a[i .. i + 1]) - parseHexInt(b[i .. i + 1])))

const TilesApart = 3
  ## Levels a tile's mean color may move and the picture is the one held: what
  ## another rounding of a blend or of a letter's edge costs, where a line of
  ## text that is gone was 28 over a tile of 32 pixels.

proc checkHeld(label, mode: string, now: JsonNode, images: seq[Image]) =
  if not recorded.hasKey(label): recorded[label] = newJObject()
  recorded[label][mode] = now
  let was = held{label, mode}
  checkpoint label & ", " & mode
  check not was.isNil
  if was.isNil: return
  check now["states"] == was["states"]
  check now["sleeps"] == was["sleeps"]
  let (pictures, before) = (now{"pictures"}.getElems(), was{"pictures"}.getElems())
  check pictures.len == before.len
  for i in 0 ..< min(pictures.len, before.len):
    let d = apart(pictures[i].getStr(), before[i].getStr())
    if d > TilesApart: shots(label & " " & mode, i + 1, images[i])
    checkpoint "render " & $(i + 1) & ": a tile is " & $d & " levels from the one held"
    check d <= TilesApart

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
        let now = run(graph, config, item["steps"], others)
        if item.hasKey("files"): putFiles(item["files"])
        asBoard(false)
        httpRequestSeam = nil
        checkpoint ["as a host decodes", "as a device decodes", "as a board"][mode]
        if item{"fails"}.getBool(): check errors(now.log).len > 0
        else: check errors(now.log) == newSeq[string]()
        let round = item{"round"}.getInt()
        checkHeld(name, ["host", "device", "board"][mode],
          holds(now, round == 0 and not (item.hasKey("files") and errors(now.log).len > 0)), now.images)
        # Pictures dealt at random: every one once a round.
        if round > 0:
          check now.images.len mod round == 0
          for i in 0 ..< now.images.len:
            for j in i + 1 ..< now.images.len:
              if i div round == j div round: check not samePixels(now.images[i], now.images[j])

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
    let now = run(graph, testConfig(64, 48), %*[{"event": "render"}], @[])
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
    for (scene, others) in [(inner, newSeq[JsonNode]()), (outer, @[inner])]:
      upload(scene, others)
      let config = testConfig(64, 48)
      let instance = init(scene["id"].getStr().SceneId, config, storeLogger(LogStore()), %*{})
      discard render(instance, ExecutionContext(scene: instance, event: "render", payload: %*{}, hasImage: false,
        loopIndex: 0, loopKey: "."))
      checkpoint scene["name"].getStr() & ": " & $depth(instance)
      check depth(instance) in 1 .. 13
      letGo(instance)

suite "a photo there is no memory to keep":
  # A board whose canvas leaves no room for a second picture (a reTerminal
  # E1004): a cached photo is fetched at every render, and has to be the one
  # it was while the cache holds.
  const pick = "export function get(app) {\n  frameos.setState('runs', (app.state.runs || 0) + 1)\n" &
    "  const r = frameos.fetchImage('https://photos.test/pick-' + app.state.runs + '-another.png')\n  PAINT\n  return r.image\n}\n"
  let config = testConfig(64, 48)
  var downloaded: seq[string]
  var leadsTo = ""

  proc graph(photo: JsonNode, apps = newJObject(), seconds = "60"): JsonNode =
    photo["cache"] = %*{"enabled": true, "durationEnabled": true, "duration": seconds}
    %*{"id": "tests/graph/photo", "name": "photo", "fields": [{"name": "runs", "type": "integer", "value": "0"}], "apps": apps,
      "nodes": [{"id": "r", "type": "event", "data": {"keyword": "render"}},
        {"id": "i", "type": "app", "data": {"keyword": "render/image", "config": {}}},
        {"id": "p", "type": "app", "data": photo}],
      "edges": [{"id": "1", "source": "r", "sourceHandle": "next", "target": "i", "targetHandle": "prev"},
        {"id": "2", "source": "p", "sourceHandle": "fieldOutput", "target": "i", "targetHandle": "fieldInput/image"}]}
  proc own(paint: string): (JsonNode, JsonNode) =
    (%*{"keyword": "pick", "config": {}}, %*{"pick": {"sources": {"app.ts": pick.replace("PAINT", paint),
      "config.json": $(%*{"name": "Pick", "category": "data", "fields": [], "output": [{"name": "image", "type": "image"}]})}}})
  proc thrice(scene: JsonNode, memory = 400 * 1024, between: proc() = nil): Run =
    downloaded.setLen(0)
    asBoard(true, config, memory)
    contextDownloadHook = proc(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
        boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
      downloaded.add url
      if "stale" in url: raise newException(IOError, "HTTP 410")
      stubDownload(url, maxBytes, target, fit, boundWidth, boundHeight)
    fetchRedirectHook = proc(url: string): string = leadsTo
    httpRequestSeam = web
    result = run(scene, config, %*[{"event": "render"}, {"event": "render"}, {"event": "render"}], @[], between)
    httpRequestSeam = nil
    fetchRedirectHook = nil
    asBoard(false)

  proc picks(runs: varargs[int]): seq[string] =
    ## The addresses that run and that run of the app asked for.
    for run in runs: result.add "https://photos.test/pick-" & $run & "-another.png"

  test "an app that picks another photo every time is not run again":
    let (photo, apps) = own("")
    let now = thrice(graph(photo, apps))
    check errors(now.log) == newSeq[string]()
    check now.states[^1]{"runs"}.getInt() == 1
    check downloaded == picks(1, 1, 1)
  test "nor by the interpreter that comes after one let go for its memory":
    let (photo, apps) = own("")
    let now = thrice(graph(photo, apps), between = proc() = releaseIdleJsAppRuntimes("low memory"))
    check errors(now.log) == newSeq[string]()
    check now.states[^1]{"runs"}.getInt() == 1
    check downloaded == picks(1, 1, 1)
  test "one that painted over its photo is, with a photo of its own":
    let (photo, apps) = own("frameos.draw(r.image, '<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"8\" height=\"8\"/>')")
    let now = thrice(graph(photo, apps))
    check errors(now.log) == newSeq[string]()
    check now.states[^1]{"runs"}.getInt() == 3
    check downloaded == picks(1, 2, 3)
  test "a cache that has run out takes the next photo":
    let (photo, apps) = own("")
    let now = thrice(graph(photo, apps, "-1")) # (the test's clock stands still)
    check now.states[^1]{"runs"}.getInt() == 3
    check downloaded == picks(1, 2, 3)
  test "with room for it, it is fetched once":
    let (photo, apps) = own("")
    let now = thrice(graph(photo, apps), memory = 8 * 1024 * 1024)
    check now.states[^1]{"runs"}.getInt() == 1
    check downloaded == picks(1)
  test "an address that led elsewhere is asked for where it led":
    const url = "https://photos.test/random-another.png"
    let photo = %*{"keyword": "data/downloadImage", "config": {"url": url}}
    defer: leadsTo = ""
    leadsTo = "https://cdn.test/photo-7.png"
    discard thrice(graph(photo))
    check downloaded == @[url, leadsTo, leadsTo]
    # And where it was first when that has gone.
    leadsTo = "https://cdn.test/stale-7.png"
    let now = thrice(graph(photo))
    check downloaded == @[url, leadsTo, url, leadsTo, url]
    # (The address gives another picture each time: the second and the third, each drawn as it would be first.)
    let fresh = thrice(graph(photo, seconds = "-1"))
    for i in 0 .. 2: check samePixels(now.images[i], fresh.images[i])

suite "service keys in a scene of nodes":
  # docs/service-keys.md: the scene's one app asks for what its own apps name,
  # and gets its scene's keys.
  const id = "tests/graph/keys"
  proc keysConfig(): FrameConfig =
    result = testConfig(64, 48)
    result.settings = %*{"photos": {"apiKey": "k-default"}}
    result.serviceKeys = %*{"v": 1,
      "keys": {"k_mine00000001": {"service": "photos", "values": {"apiKey": "k-mine"}}},
      "scenes": {id: {"photos": "k_mine00000001", "words": nil}},
      "services": {"photos": {"fields": [{"name": "apiKey"}], "hosts": ["photos.test"]}}}
  proc app(source: string, output: string, settings: JsonNode): JsonNode =
    %*{"sources": {"app.ts": source, "config.json": $(%*{"name": "Own", "category": "data", "fields": [],
      "settings": settings, "output": [{"name": "value", "type": output}]})}}
  let scene = %*{"id": id, "name": "keys", "fields": [{"name": "key", "type": "string", "value": ""}],
    "apps": {
      "photo": app("""export function get() {
        frameos.setState("key", frameos.getSetting("photos", "apiKey"))
        return frameos.fetchImage("https://photos.test/one.png?key=" + frameos.secret("photos", "apiKey")).image
      }""", "image", %*["photos"]),
      "words": app("export const get = () => String(frameos.secret('words', 'apiKey'))", "string", %*["words", "photos"])},
    "nodes": [{"id": "r", "type": "event", "data": {"keyword": "render"}},
      {"id": "i", "type": "app", "data": {"keyword": "render/image", "config": {}}},
      {"id": "p", "type": "app", "data": {"keyword": "photo", "config": {},
        "cache": {"enabled": true, "durationEnabled": true, "duration": "60"}}},
      {"id": "t", "type": "app", "data": {"keyword": "render/text", "config": {}}},
      {"id": "w", "type": "app", "data": {"keyword": "words", "config": {}}}],
    "edges": [{"id": "1", "source": "r", "sourceHandle": "next", "target": "i", "targetHandle": "prev"},
      {"id": "2", "source": "p", "sourceHandle": "fieldOutput", "target": "i", "targetHandle": "fieldInput/image"},
      {"id": "3", "source": "i", "sourceHandle": "next", "target": "t", "targetHandle": "prev"},
      {"id": "4", "source": "w", "sourceHandle": "fieldOutput", "target": "t", "targetHandle": "fieldInput/text"}]}

  test "the scene declares what its apps name, each once":
    upload(scene, @[])
    let instance = init(id.SceneId, keysConfig(), storeLogger(LogStore()), %*{})
    check InterpretedFrameScene(instance).declaredServices == @["photos", "words"]
    letGo(instance)

  test "its apps get its keys, and where a keyed address led is told to nobody":
    # A cached photo with no room in memory is asked for again, where the
    # address led the first time: that one has the key in it.
    let config = keysConfig()
    var downloaded: seq[string]
    asBoard(true, config, 400 * 1024)
    contextDownloadHook = proc(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
        boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
      downloaded.add url
      stubDownload(url, maxBytes, target, fit, boundWidth, boundHeight)
    fetchRedirectHook = proc(url: string): string = url & "&led=1"
    let now = run(scene, config, %*[{"event": "render"}, {"event": "render"}], @[])
    fetchRedirectHook = nil
    asBoard(false)
    check errors(now.log) == newSeq[string]()
    check now.states[^1]{"key"}.getStr() == "k-mine"
    check downloaded == @["https://photos.test/one.png?key=k-mine", "https://photos.test/one.png?key=k-mine"]
    for entry in now.log: check "k-mine" notin $entry

# The feed and the bins of the suite below, as they are now; "" is no network,
# which a frame's client raises.
var feedNow, binsNow: string

proc feeds(url: string): tuple[code: int, body: string] {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    let body = if "bins" in url: binsNow else: feedNow
    if body.len == 0: raise newException(IOError, "Could not resolve the host")
    (200, body)

suite "a value with a component in it":
  test "is made again when its interpreter comes back, never read back from text":
    # An app's tree leaves its components as elements, and a
    # function has no word in text: a node's value kept through the text
    # that M is handed on in (a board short of memory lets the interpreter
    # go) lost them, and an <svg> drew without the parts a component drew
    # (Visited world map's title on the E1004, the UX bench, 2026-12-19).
    const drawing = "function Mark({ fill }) {\n  return <rect x=\"0\" y=\"0\" width=\"32\" height=\"24\" fill={fill} />\n}\n" &
      "export function get(app) {\n  return (\n    <svg viewBox=\"0 0 64 48\" width={64} height={48}>\n" &
      "      <rect x=\"0\" y=\"0\" width=\"64\" height=\"48\" fill=\"#ffffff\" />\n      <Mark fill=\"#000000\" />\n    </svg>\n  )\n}\n"
    let scene = %*{"id": "tests/graph/component", "name": "component",
      "apps": {"mark": {"sources": {"app.tsx": drawing, "config.json": $(%*{"name": "Mark", "category": "data",
        "fields": [], "output": [{"name": "image", "type": "image"}]})}}},
      "nodes": [{"id": "r", "type": "event", "data": {"keyword": "render"}},
        {"id": "i", "type": "app", "data": {"keyword": "render/image", "config": {}}},
        {"id": "a", "type": "app", "data": {"keyword": "mark", "config": {},
          "cache": {"enabled": true, "durationEnabled": true, "duration": "3600"}}}],
      "edges": [{"id": "1", "source": "r", "sourceHandle": "next", "target": "i", "targetHandle": "prev"},
        {"id": "2", "source": "a", "sourceHandle": "fieldOutput", "target": "i", "targetHandle": "fieldInput/image"}]}
    let render = %*{"event": "render"}
    let now = run(scene, testConfig(64, 48), %*[render, render, render], @[],
      proc() = releaseIdleJsAppRuntimes("low memory"))
    for image in now.images:
      check image[4, 4] == rgba(0, 0, 0, 255)
      check image[60, 40] == rgba(255, 255, 255, 255)

suite "data that could not be made anew":
  # A kitchen calendar: a feed downloaded and read by an app that caches by its
  # input, an app that fetches by itself and caches by time, and a code node
  # that puts the two together. Its Wi-Fi went, and for days it drew an empty
  # month over the events it had (2026-12-12).
  const parse = "export function get(app) {\n  const text = app.config.ical\n" &
    "  if (!text.startsWith('feed:')) throw new Error('not a feed')\n  return text.slice(5).split(',')\n}\n"
  const fetches = "export function get(app) {\n  const r = frameos.httpRequest('https://bins.test/bins')\n" &
    "  if (r.status != 200) throw new Error('no bins: ' + r.error)\n  return r.body.split(',')\n}\n"
  # One that reads its feed as a stream, and says an empty one is no events.
  const reads = "export function get(app) {\n  const lines = frameos.openLines(app.config.ical)\n" &
    "  const text = (lines && frameos.nextLine(lines)) || ''\n  if (!text) {\n    app.logError('No data')\n    return []\n  }\n" &
    "  return text.slice(5).split(',')\n}\n"
  proc app(source: string, fields: JsonNode): JsonNode =
    %*{"sources": {"app.ts": source, "config.json": $(%*{"name": "Events", "category": "data", "fields": fields,
      "output": [{"name": "events", "type": "json"}]})}}
  proc calendar(source: JsonNode): JsonNode =
    ## `source`: the node the feed's text comes from.
    %*{"id": "tests/graph/calendar", "name": "calendar",
      "fields": [{"name": "typed", "type": "string", "value": "feed:typed"}],
      "apps": {"parse": app(parse, %*[{"name": "ical", "type": "string", "value": ""}]), "bins": app(fetches, %*[])},
      "nodes": [{"id": "r", "type": "event", "data": {"keyword": "render"}},
        {"id": "t", "type": "app", "data": {"keyword": "render/text", "config": {}}},
        {"id": "all", "type": "code", "data": {"codeJS": "[...cal, ...bins].join(' ')", "logOutput": true,
          "codeArgs": [{"name": "cal", "type": "json"}, {"name": "bins", "type": "json"}],
          "codeOutputs": [{"name": "value", "type": "string"}]}},
        {"id": "cal", "type": "app", "data": {"keyword": "parse", "config": {}, "cache": {"enabled": true, "inputEnabled": true}}},
        # (The test's clock stands still: -1 has always run out.)
        {"id": "bins", "type": "app", "data": {"keyword": "bins", "config": {},
          "cache": {"enabled": true, "durationEnabled": true, "duration": "-1"}}},
        source],
      "edges": [{"id": "1", "source": "r", "sourceHandle": "next", "target": "t", "targetHandle": "prev"},
        {"id": "2", "source": "all", "sourceHandle": "fieldOutput", "target": "t", "targetHandle": "fieldInput/text"},
        {"id": "3", "source": "cal", "sourceHandle": "fieldOutput", "target": "all", "targetHandle": "codeField/cal"},
        {"id": "4", "source": "bins", "sourceHandle": "fieldOutput", "target": "all", "targetHandle": "codeField/bins"},
        {"id": "5", "source": "feed", "sourceHandle": "fieldOutput", "target": "cal", "targetHandle": "fieldInput/ical"}]}
  let download = %*{"id": "feed", "type": "app", "data": {"keyword": "data/downloadUrl", "config": {"url": "https://feed.test/cal"}}}
  let typedIn = %*{"id": "feed", "type": "state", "data": {"keyword": "typed"}}

  proc drawn(scene, steps: JsonNode, web: seq[(string, string)], letGoOf = false): (seq[string], Run) =
    ## What the code node gave at each render. `web`: the feed and the bins at
    ## each step. `letGoOf`: the interpreter goes between two renders.
    var at = 0
    proc next() =
      if at < web.len: (feedNow, binsNow) = web[at]
      inc at
    next()
    httpRequestSeam = feeds
    let now = run(scene, testConfig(64, 48), steps, @[], proc() =
      next()
      if letGoOf: releaseIdleJsAppRuntimes("low memory"))
    httpRequestSeam = nil
    (now.log.filterIt(it{"event"}.getStr() == "codeNode:output").mapIt(it{"value"}.getStr()), now)
  let render = %*{"event": "render"}
  proc kept(log: seq[JsonNode]): int =
    log.countIt("keeping the one from" in it{"message"}.getStr())

  test "stays what it was while there is no network, and is new again after":
    for letGoOf in [false, true]:
      let (gave, now) = drawn(calendar(download), %*[render, render, render, render],
        @[("feed:a,b", "x"), ("", ""), ("", ""), ("feed:a,c", "y")], letGoOf)
      check gave == @["a b x", "a b x", "a b x", "a c y"]
      check kept(now.log) == 4
      # What failed is still said, and said of the node that did.
      check now.log.countIt(it{"event"}.getStr() == "interpreter:nodeError" and it{"sourceNodeId"}.getStr() == "bins") == 2

  test "nor is a feed read as a stream an empty one":
    let scene = calendar(download)
    scene["apps"]["parse"] = app(reads, %*[{"name": "ical", "type": "string", "value": "", "capabilities": {"byteIter": {}}}])
    for letGoOf in [false, true]:
      let (gave, now) = drawn(scene, %*[render, render, render], @[("feed:a,b", "x"), ("", "x"), ("feed:a,c", "x")], letGoOf)
      check gave == @["a b x", "a b x", "a c x"]
      check kept(now.log) == 1
      check now.log.countIt(it{"error"}.getStr() == "No data") == 0

  test "one that fails leaves the other new":
    check drawn(calendar(download), %*[render, render], @[("feed:a", "x"), ("", "y")])[0] == @["a x", "a y"]
    check drawn(calendar(download), %*[render, render], @[("feed:a", "x"), ("feed:b", "")])[0] == @["a x", "b x"]

  test "with nothing from before, a failure is a failure":
    let (gave, now) = drawn(calendar(download), %*[render, render], @[("", ""), ("feed:a", "x")])
    check gave == @["", "a x"]
    check kept(now.log) == 0

  test "an input that was made and is another one now is not answered with the old":
    let (gave, now) = drawn(calendar(typedIn),
      %*[render, {"event": "setSceneState", "payload": {"state": {"typed": "nothing"}}}, render],
      @[("", "x"), ("", "x"), ("", "x")])
    check gave == @["typed x", "x"]
    check kept(now.log) == 0

  test "a value with no room beside the old one lets the old one go":
    let scene = calendar(download)
    scene["apps"]["bins"]["sources"]["app.ts"] = %fetches.replace("'no bins: ' + r.error", "'out of memory'")
    check drawn(scene, %*[render, render], @[("feed:a", "x"), ("feed:a", "")])[0] == @["a x", "a"]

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
  const dir = "../e2e/scenes"
  let scenes = scenesOf(dir)
  for path in sceneFiles(dir):
    let parsed = parseJson(readFile(path))
    for given in (if parsed.kind == JArray: parsed.elems else: @[parsed]):
      if given.kind != JObject or given{"nodes"}.isNil or given["nodes"].len == 0: continue
      let label = path.splitFile().name & (if parsed.kind == JArray: " / " & given{"name"}.getStr() else: "")
      test label:
        # The tree's own name their local pictures from e2e/.
        let graph = withWholePaths(given, dir.parentDir)
        let frame = graph{"e2eFrame"}
        let config = if frame.isNil: testConfig(320, 480)
          else: testConfig(frame["width"].getInt(), frame["height"].getInt())
        var steps = %*[{"event": "render"}]
        for event in graph{"e2eEvents"}.getElems():
          if event.kind == JObject and event.hasKey("event"):
            steps.add %*{"event": event["event"], "payload": event{"payload"}}
            steps.add %*{"event": "render"}
        var others: seq[JsonNode]
        family(scenes, graph, others)
        for board in [false, true]:
          # They run with no network: a picture one fetches is the test's photo.
          asBoard(board, config)
          httpRequestSeam = web
          let now = run(graph, config, steps, others)
          asBoard(false)
          httpRequestSeam = nil
          checkHeld("e2e: " & label, if board: "board" else: "host", holds(now), now.images)

if getEnv("FRAMEOS_GRAPH_RECORD") == "1":
  # One line a graph: a change to one is one line of a diff.
  var lines: seq[string]
  for name, held in recorded: lines.add escapeJson(name) & ":" & $held
  writeFile(HeldPath, "{" & lines.join(",\n") & "}\n")
