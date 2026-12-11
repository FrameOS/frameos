## The Weather sample is one app: the forecast, the icon set and the panel
## that draws one of its three views are modules of it, and where the graph
## had a Split node with a panel under an image node in each row, the app
## puts each panel's SVG in its row of one document. Through the interpreter,
## Open-Meteo answered at the request seam: the rows where the Split node put
## them, one panel on a round frame, and what is asked of the network.

import std/[json, math, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../js_runtime/app_runtime
import ./repo_scenes

const Sample = "../repo/scenes/samples/Weather/scenes.json"

var
  requests: seq[string]
  answers = true
  logged: seq[string]

proc forecast(): JsonNode =
  ## A week from Open-Meteo, hour by hour: mild days, cold nights.
  var time, temperature, feels, precipitation, code, wind = newJArray()
  var days, dayCode, high, low, rain, sunrise, sunset = newJArray()
  for d in 0 ..< 7:
    let day = "2026-12-" & align($(8 + d), 2, '0')
    days.add %day
    dayCode.add %[61, 3, 80, 71, 2, 0, 95][d]
    high.add %(9.5 + d.float)
    low.add %(-2.0 + d.float * 0.5)
    rain.add %(if d mod 2 == 0: 2.4 else: 0.0)
    sunrise.add %(day & "T08:32")
    sunset.add %(day & "T16:38")
    for h in 0 ..< 24:
      let t = 4.0 + 6.0 * sin((h - 9).float / 24.0 * 2.0 * PI) + d.float * 0.7
      time.add %(day & "T" & align($h, 2, '0') & ":00")
      temperature.add %round(t, 1)
      feels.add %round(t - 2.1, 1)
      precipitation.add %(if h mod 7 == 0: 0.6 else: 0.0)
      code.add %[0, 1, 2, 3, 45, 61, 63, 71][(h div 3 + d) mod 8]
      wind.add %round(12.0 + 8.0 * sin(h.float / 5.0), 1)
  %*{
    "utc_offset_seconds": 3600, "timezone": "Europe/Brussels",
    "current_weather": {"time": "2026-12-08T14:15", "temperature": 7.4, "windspeed": 18.2,
      "winddirection": 245, "is_day": 1, "weathercode": 61},
    "hourly_units": {"temperature_2m": "°C", "precipitation": "mm", "windspeed_10m": "km/h"},
    "hourly": {"time": time, "temperature_2m": temperature, "apparent_temperature": feels,
      "precipitation": precipitation, "weathercode": code, "windspeed_10m": wind},
    "daily_units": {"temperature_2m_max": "°C", "precipitation_sum": "mm"},
    "daily": {"time": days, "weathercode": dayCode, "temperature_2m_max": high, "temperature_2m_min": low,
      "precipitation_sum": rain, "sunrise": sunrise, "sunset": sunset},
  }

jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[(string, string)]): (int, string) {.gcsafe.} =
  {.cast(gcsafe).}:
    requests.add url
    if not answers:
      return (500, "{}")
    if "geocoding-api.open-meteo.com" in url:
      return (200, $(%*{"results": [{"name": "Brussels", "latitude": 50.85, "longitude": 4.35,
        "country": "Belgium", "admin1": "Brussels Capital", "timezone": "Europe/Brussels"}]}))
    (200, $forecast())

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr().toLowerAscii(): logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc start(width = 800, height = 480, state = %*{}, device = ""): FrameScene =
  requests = @[]
  logged = @[]
  answers = true
  let inputs = parseInterpretedSceneInputs($repoScenes(Sample))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for sceneId, exported in buildInterpretedScenes(inputs):
    uploaded[sceneId] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "weather", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, device: device)
  init(inputs[0].id, config, logger(config), state)

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc apart(a, b: ColorRGBX): int =
  abs(a.r.int - b.r.int) + abs(a.g.int - b.g.int) + abs(a.b.int - b.b.int)

proc rowTops(image: Image): seq[int] =
  ## Where a row begins, down the left edge: a panel's ground is a gradient
  ## from its own top to its own bottom, so it runs on smoothly inside a row
  ## and starts anew at the next.
  for y in 4 ..< image.height - 4:
    if apart(image[2, y - 1], image[2, y]) > 12 and apart(image[2, y - 1], image[2, y - 3]) <= 4:
      result.add y

suite "the Weather sample as one app":
  test "the scene is its app":
    let scene = repoScenes(Sample)[0]
    check scene["app"].getStr() == "weatherPanels"
    check not scene.hasKey("nodes")
    check scene["apps"].len == 1

  test "stacked: the current conditions over the forecast, two fifths and three":
    for (width, height) in [(800, 480), (480, 800), (1304, 984)]:
      let image = start(width, height).draw()
      check image.rowTops() == @[int(height.float * 2 / 5 + 0.5)]
      check logged.len == 0

  test "full: now, the hours and the days, in 5, 4 and 4 thirteenths":
    for (width, height) in [(800, 480), (480, 800)]:
      let image = start(width, height, %*{"mode": "full"}).draw()
      let first = int(height.float * 5 / 13 + 0.5)
      check image.rowTops() == @[first, first + int(height.float * 4 / 13 + 0.5)]
      check logged.len == 0

  test "one view fills the frame":
    for mode in ["current", "hourly", "daily"]:
      let image = start(state = %*{"mode": mode}).draw()
      check image.rowTops().len == 0
      check logged.len == 0

  test "a round frame's stacked mode is one panel around the circle":
    let image = start(466, 466, device = "amoled.co5300_466x466").draw()
    check image.rowTops().len == 0
    # Full is still its three rows there, each following the circle.
    let full = start(466, 466, %*{"mode": "full"}, device = "amoled.co5300_466x466").draw()
    check full.rowTops() == @[179, 322]
    check logged.len == 0

  test "the views differ, and so do the forecast's two":
    let stacked = start().draw()
    let daily = start(state = %*{"stackedMode": "daily"}).draw()
    var above, below = 0
    for y in 0 ..< 480:
      for x in 0 ..< 800:
        if apart(stacked[x, y], daily[x, y]) > 30:
          if y < 192: inc above else: inc below
    # The same current conditions over another forecast.
    check above == 0
    check below > 3000

  test "the forecast is asked for once in a quarter of an hour, in the scene's place and units":
    let scene = start(state = %*{"location": "Brussels", "language": "nl", "temperatureUnit": "fahrenheit"})
    discard scene.draw()
    discard scene.draw()
    check requests.len == 2
    check "geocoding-api.open-meteo.com/v1/search?name=Brussels" in requests[0]
    check "language=nl" in requests[0]
    check "api.open-meteo.com/v1/forecast" in requests[1]
    check "temperature_unit=fahrenheit" in requests[1]
    check "forecast_days=7" in requests[1]
    # Another unit is another forecast.
    scene.state["temperatureUnit"] = %"celsius"
    discard scene.draw()
    check requests.len == 4
    check "temperature_unit=celsius" in requests[3]

  test "an answer that failed is not kept: the panel says so and the next render asks again":
    let scene = start()
    answers = false
    let failed = scene.draw()
    check requests.len == 1
    check failed.rowTops() == @[192]
    discard scene.draw()
    check requests.len == 2
    answers = true
    let image = scene.draw()
    check requests.len == 4
    var differing = 0
    for y in 0 ..< 480:
      for x in 0 ..< 800:
        if apart(failed[x, y], image[x, y]) > 30: inc differing
    check differing > 3000
