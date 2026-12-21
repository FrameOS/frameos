## Host experiment (not a test): a Windows 98 window dragged by its title bar,
## frame by frame, on an 800x480 RGB565 canvas whose three buffers are an LCD's,
## with the render probe's phases each frame.
import std/[json, monotimes, os, strutils, tables, times]
import pixie
import ../channels
import ../interpreter
import ../scene_rhythm
import ../types
import ../render_probe
import ../js_runtime/app_runtime
import ../utils/svg_frames
import ../events_gen
import ./repo_scenes

const
  Samples = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"
  W = 800
  H = 480
  Layout = "layout-windows-98"

proc panel(id, name, hex: string, size: string): JsonNode =
  %*{"id": id, "name": name, "settings": {"execution": "interpreted", "refreshInterval": 3600,
    "backgroundColor": hex, "windowSize": size},
    "fields": [], "apps": {}, "layout": {"sceneId": Layout},
    "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
      {"id": "2", "type": "app", "data": {"keyword": "render/color", "config": {"color": hex}}}],
    "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "2", "targetHandle": "prev"}]}

let layout = repoScenes(Samples / "Windows 98 layout" / "scenes.json")[0]
var tap = repoScenes(Samples / "Tap counter" / "scenes.json")[0]
tap["layout"] = %*{"sceneId": Layout}
tap["settings"]["windowSize"] = %"360x300"
var allScenes = %*[layout, tap, panel("tests/red", "Red", "#ff0000", "320x240")]
setUploadedInterpretedScenes(parseInterpretedScenes($allScenes))
resetInterpretedScenes()

let config = FrameConfig(name: "desktop", mode: "rpios", device: "framebuffer", width: W, height: H, rotate: 0,
  scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false,
  assetsPath: getTempDir() / "frameos-windrag-bench")
proc logger(): Logger =
  var l = Logger(frameConfig: config, enabled: true)
  l.log = proc(payload: JsonNode) =
    {.cast(gcsafe).}:
      if payload{"event"}.getStr().contains("error"): echo "LOG ", payload
  l.enable = proc() = l.enabled = true
  l.disable = proc() = l.enabled = false
  l
var hosted = initTable[string, FrameScene]()
var current: FrameScene
proc hostScene(id: string): FrameScene =
  result = hosted.getOrDefault(id, nil)
  if result.isNil:
    result = init(id.SceneId, config, logger(), %*{})
    hosted[id] = result
hostSceneFor = proc(sceneId: SceneId): FrameScene {.closure, gcsafe.} =
  {.cast(gcsafe).}:
    hostScene(sceneId.string)
let tapId = tap["id"].getStr()
windowSceneListing = proc(): JsonNode {.closure, gcsafe.} =
  {.cast(gcsafe).}:
    %*[{"id": tapId, "name": "Tap counter", "windowSize": "360x300"},
       {"id": "tests/red", "name": "Red", "windowSize": "320x240"}]
builtInScenesStay = true
if not existsEnv("NOGEN"):
  rhythmCanvasGeneration = proc(canvas: Image): int64 {.nimcall, raises: [].} = 0

var bufs: array[3, Image]
for b in 0 .. 2: bufs[b] = newImage565(W, H)
panelBufferGeneration = proc(buffer: pointer): int64 {.nimcall, raises: [].} = 0
var n = 0
var writes: array[3, uint32]
var clock = 1000.0
proc frame(label: string) =
  clock += 0.03
  rhythmClockOverride = clock
  let image = bufs[n mod 3]
  discard
  beginPanelFrame(image.bufferPointer, writes[n mod 3])
  probeOn = true
  probeReset()
  let t0 = getMonoTime()
  let context = ExecutionContext(scene: current, event: "render", payload: %*{}, image: image, hasImage: true,
    loopIndex: 0, loopKey: ".", nextSleep: -1)
  discard render(current, context)
  let ms = (getMonoTime() - t0).inMicroseconds.float / 1000
  endPanelFrame()
  echo label, " #", n, " ", ms.formatFloat(ffDecimal, 2), " ms px ", svgFramePixelsForTest, " getus ", probeNsForTest(phGet) div 1000, " |", probeLine((0, 0, 0, 0))
  inc n
proc settle() =
  while true:
    let (ok, _) = eventChannel.tryRecv()
    if not ok: break
proc send(event: string, payload: JsonNode) =
  let t0 = getMonoTime()
  runEvent(current, ExecutionContext(scene: current, event: event, payload: payload, loopIndex: 0, loopKey: ".",
    nextSleep: -1))
  settle()
  echo "  ", event, " ", (getMonoTime() - t0).inMicroseconds, " us"
proc at(x, y: float, buttons = 1): JsonNode =
  %*{"x": x, "y": y, "pointerId": 1, "pointerType": "touch", "buttons": buttons, "atMs": n * 30}

current = hostScene("tests/red")
wearLayout(current)
frame("open")
current = hostScene(tap["id"].getStr())
wearLayout(current)
frame("open2")
frame("open3")
let desk = current.wornLayout
var win: JsonNode
for w in desk.state{"wins"}:
  if w{"id"}.getStr() == tap["id"].getStr(): win = w
echo "window ", win
let (x0, y0) = (win{"x"}.getFloat(), win{"y"}.getFloat())
var x = x0 + 80
var y = y0 + 12
send("pointerDown", at(x, y))
frame("press")
for i in 0 ..< 12:
  x -= 9
  y += 6
  send("pointerMove", at(x, y))
  frame("move")
send("pointerUp", at(x, y, 0))
frame("up")
for w in desk.state{"wins"}:
  if w{"id"}.getStr() == tap["id"].getStr(): echo "after ", w
if existsEnv("DUMP"):
  let whole = newImage565(W, H)
  let context = ExecutionContext(scene: current, event: "render", payload: %*{}, image: whole, hasImage: true,
    loopIndex: 0, loopKey: ".", nextSleep: -1)
  discard render(current, context)
  whole.writeFile(getEnv("DUMP"))
