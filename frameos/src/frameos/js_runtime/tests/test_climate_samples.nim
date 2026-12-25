## The samples made for a frame with a climate sensor (docs/climate.md): Room
## climate, Climate clock, Desk weather station and Comfort zone. Each is run
## for real through the JS app runtime on the reTerminal Sticky's panel both
## ways up, the E1001's and E1002's, a big one and an LCD, with a sensor
## stubbed in (`climateReader`), with one that does not answer and without one.
## What the apps say is their own app.test.ts's; here they draw.
import std/[json, math, os, strutils, times, unittest]
import pixie
import frameos/js_runtime/app_runtime
import frameos/types
import frameos/utils/http_client
import frameos/values
import ../../tests/repo_scenes

const
  Samples = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"
  Names = ["Room climate", "Climate clock", "Desk weather station", "Comfort zone"]
  Panels = [
    (name: "sticky", width: 480, height: 800, device: "waveshare.EPD_3in97"),
    (name: "sticky-landscape", width: 800, height: 480, device: "waveshare.EPD_3in97"),
    (name: "e1002", width: 800, height: 480, device: "waveshare.EPD_7in3e"),
    (name: "e1003", width: 1404, height: 1872, device: "waveshare.EPD_10in3"),
    (name: "lcd", width: 800, height: 600, device: "framebuffer"),
    (name: "small", width: 400, height: 300, device: "waveshare.EPD_4in2_V2"),
  ]

var sensor = -1
var air = (celsius: 21.4, humidity: 46.0)

climateReader = proc (celsius, humidity: var float): int {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    celsius = air.celsius
    humidity = air.humidity
    sensor

proc testLogger(config: FrameConfig, errors: ref seq[string]): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if payload{"error"} != nil or payload{"event"}.getStr() == "error":
      errors[].add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc draw(name: string, panel: tuple[name: string, width, height: int, device: string], shot: string,
    history: JsonNode = nil, place = ""): tuple[image: Image, nextSleep: float, state: JsonNode] =
  let scene = repoScenes(Samples / name / "scenes.json")[0]
  let keyword = scene["app"].getStr()
  let app = scene["apps"][keyword]
  let config = FrameConfig(width: panel.width, height: panel.height, rotate: 0, scalingMode: "cover",
    saveAssets: %*false, assetsPath: "/tmp", device: panel.device)
  var state = newJObject()
  for field in scene["fields"]:
    state[field["name"].getStr()] = field["value"]
  if history != nil:
    state["history"] = history
  if place.len > 0:
    state["location"] = %*place
  let errors = new seq[string]
  let frameScene = FrameScene(id: "climate".SceneId, frameConfig: config, state: state,
    logger: testLogger(config, errors))
  let owner = AppRoot(nodeId: 1.NodeId, nodeName: "app", appKeyword: keyword, scene: frameScene, frameConfig: config)
  let runtime = newJsAppRuntime(category = "data", outputType = "image",
    source = app["sources"]["app.tsx"].getStr(), sourceName = "app.tsx", sources = app["sources"])
  let context = ExecutionContext(scene: frameScene, event: "render", payload: %*{}, hasImage: true,
    image: newImage(panel.width, panel.height), loopIndex: 0, loopKey: ".", nextSleep: -1,
    decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "stretch")
  result.image = runtime.get(owner, %*{}, context).asImage()
  result.nextSleep = context.nextSleep
  result.state = frameScene.state
  checkpoint name & " on " & panel.name & ": " & $errors[]
  check errors[].len == 0
  # FRAMEOS_CLIMATE_SHOTS=<dir>: what they drew, as PNGs.
  let dir = getEnv("FRAMEOS_CLIMATE_SHOTS")
  if dir.len > 0:
    createDir(dir)
    result.image.writeFile(dir / name & "-" & panel.name & "-" & shot & ".png")

proc colors(image: Image): int =
  ## How many of a sample of the picture's pixels are not its corner's color.
  let back = image[1, 1]
  for y in countup(0, image.height - 1, 3):
    for x in countup(0, image.width - 1, 3):
      if image[x, y] != back:
        inc result

jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  if "geocoding" in url:
    (200, $(%*{"results": [{"name": (if "Llan" in url: "Llanfairpwllgwyngyll" else: "Brussels"), "latitude": 50.85, "longitude": 4.35}]}))
  else:
    (200, """{"current": {"temperature_2m": -3.2, "relative_humidity_2m": 81}}""")

suite "the climate samples":
  test "Climate clock has the weather outside beside the room's air":
    sensor = 1
    for panel in Panels:
      let alone = draw("Climate clock", panel, "read")
      check draw("Climate clock", panel, "both", place = "Brussels").image.data != alone.image.data
      discard draw("Climate clock", panel, "long", place = "Llanfairpwllgwyngyll")

  test "draw on every panel, with a reading, without one and without a sensor":
    for name in Names:
      for panel in Panels:
        for (state, shot) in [(1, "read"), (0, "silent"), (-1, "demo")]:
          sensor = state
          let drawn = draw(name, panel, shot)
          check drawn.image.width == panel.width
          check drawn.image.height == panel.height
          check drawn.image.colors() > 100

  test "the edges of what the sensor measures":
    sensor = 1
    for (celsius, humidity, shot) in [(-12.3, 0.0, "cold"), (45.6, 100.0, "hot"), (28.4, 64.0, "humid")]:
      air = (celsius: celsius, humidity: humidity)
      for name in Names:
        discard draw(name, Panels[0], shot)
        discard draw(name, Panels[1], shot)
    air = (celsius: 21.4, humidity: 46.0)

  test "the clocks wake by the minute, Room climate keeps a reading":
    sensor = 1
    for name in ["Climate clock", "Desk weather station"]:
      let slept = draw(name, Panels[0], "read").nextSleep
      check slept > 0.0 and slept <= 60.0
    let kept = draw("Room climate", Panels[0], "read").state["history"]
    check kept["readings"].len == 1
    check kept["readings"][0][1].getFloat() == 21.4
    # The next render the same quarter hour keeps the same day.
    check draw("Room climate", Panels[0], "read", kept).state["history"]["readings"].len == 1

  test "Room climate draws the day it kept, with a gap where it was not showing":
    sensor = 1
    let slot = int(epochTime()) div 900
    var readings = newJArray()
    for i in countdown(95, 1):
      if i notin 60 .. 70:
        let turn = i.float / 96.0 * 2.0 * PI
        readings.add %*[slot - i, round(20.6 + 1.3 * cos(turn) + 0.2 * sin(turn * 5), 1), round(47.0 - 5.0 * sin(turn))]
    let history = %*{"correction": 0, "readings": readings}
    for panel in Panels:
      let drawn = draw("Room climate", panel, "day", history)
      check drawn.state["history"]["readings"].len == readings.len + 1
