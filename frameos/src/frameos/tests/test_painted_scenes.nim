## The news, painted and Weather, painted are one app each: the painter and
## the card that was drawn over its picture by a second image node are one
## `get()`, which fills the canvas with the painting and draws the card over
## it there. Through the interpreter, with OpenAI, the feed and the weather
## answered at the test seam and the picture kept in a real assets folder:
## what is asked and how often, that the painting covers the canvas with the
## card in its corner, what the scene's state keeps, and what the panel says
## without a key or when the painting fails.

import std/[base64, json, os, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../utils/http_client
import ../js_runtime/app_runtime
from ../utils/memory import setSimulatedEmbedded
import ./repo_scenes

const SamplesDir = "../repo/scenes/samples"

var
  requests: seq[tuple[url, httpMethod, body: string]]
  logged: seq[string]
  openAiStatus = 200

proc painting(): string =
  ## A square where the canvas is not: red over green over blue, a quarter,
  ## a half, a quarter.
  let image = newImage(400, 400)
  for y in 0 ..< 400:
    let color = if y < 100: rgba(230, 20, 20, 255) elif y < 300: rgba(20, 200, 20, 255) else: rgba(20, 20, 230, 255)
    for x in 0 ..< 400:
      image[x, y] = color
  encodeImage(image, PngFormat)

jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  requests.add (url, httpMethod, body)
  if url.startsWith("https://feeds.bbci.co.uk/"):
    return (200, "<rss><channel><title>World</title>" &
      "<item><title>Talks resume in the north</title><description>Envoys meet again.</description></item>" &
      "<item><title><![CDATA[A long winter ends]]></title></item></channel></rss>")
  if url == "https://api.openai.com/v1/chat/completions":
    if openAiStatus != 200: return (openAiStatus, "{}")
    let plan = %*{"title": "The Long Table", "prompt": "A long table set under a pale sky.",
      "caption": "A table set for every envoy.", "headlines": ["Talks resume in the north", "A long winter ends"]}
    return (200, $(%*{"choices": [{"message": {"content": $plan}}]}))
  if url == "https://api.openai.com/v1/images/generations":
    if openAiStatus != 200: return (openAiStatus, "{}")
    return (200, $(%*{"data": [{"b64_json": encode(painting())}]}))
  if url.startsWith("https://geocoding-api.open-meteo.com/"):
    return (200, $(%*{"results": [{"name": "Brussels", "country": "Belgium", "latitude": 50.85, "longitude": 4.35}]}))
  if url.startsWith("https://api.open-meteo.com/"):
    return (200, $(%*{"current": {"temperature_2m": 7.4, "weather_code": 3, "wind_speed_10m": 12, "is_day": 1},
      "daily": {"sunrise": [1765263600], "sunset": [1765294200]}}))
  (404, "")

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr().toLowerAscii(): logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc start(name: string, key = true): FrameScene =
  requests = @[]
  logged = @[]
  openAiStatus = 200
  let assets = getTempDir() / "frameos-painted-scenes-test"
  removeDir(assets)
  createDir(assets)
  let inputs = parseInterpretedSceneInputs($repoScenes(SamplesDir / name / "scenes.json"))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "painted", mode: "embedded", width: 800, height: 480, rotate: 0,
    scalingMode: "cover", debug: false, settings: (if key: %*{"openAI": {"apiKey": "sk-test"}} else: %*{}),
    saveAssets: %*false, assetsPath: assets)
  init(inputs[0].id, config, logger(config), %*{})

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc asked(part: string): int =
  for request in requests:
    if part in request.url: inc result

proc isRed(c: ColorRGBX): bool = c.r > 200 and c.g < 60 and c.b < 60
proc isGreen(c: ColorRGBX): bool = c.g > 170 and c.r < 60 and c.b < 60
proc isBlue(c: ColorRGBX): bool = c.b > 200 and c.r < 60 and c.g < 60

proc checkCovers(image: Image) =
  # 400x400 over 800x480 is 800x800 with 160 rows off the top and the bottom:
  # 40 rows of red, 400 of green, 40 of blue. The card is in the lower left.
  check image.width == 800 and image.height == 480
  check image[400, 16].isRed()
  check image[400, 80].isGreen()
  check image[20, 100].isGreen()
  check image[780, 240].isGreen()
  check image[780, 400].isGreen()
  check image[780, 470].isBlue()

suite "the painted samples are one app each":
  test "each is the scene's own app, with no nodes":
    for (name, key) in {"The news, painted": "newsPainted", "Weather, painted": "weatherPainted"}:
      let scene = repoScenes(SamplesDir / name / "scenes.json")[0]
      check scene["app"].getStr() == key
      check not scene.hasKey("nodes")
      check scene["apps"].len == 1

  test "The news, painted: the feed, a plan, one painting over the canvas, its placard in the corner":
    let scene = start("The news, painted")
    let image = scene.draw()
    check logged.len == 0
    check asked("feeds.bbci.co.uk") == 1
    check asked("/chat/completions") == 1
    check asked("/images/generations") == 1
    let order = parseJson(requests[^1].body)
    check order["size"].getStr() == "1536x1024"
    check "A long table set under a pale sky." in order["prompt"].getStr()
    checkCovers(image)
    # The placard: a light card in the lower left, dark words on it.
    check image[30, 300].r > 240 and image[30, 300].g > 235 and image[30, 300].b > 225
    check image[345, 455].r > 240 and image[345, 455].b > 225
    var words = 0
    for y in 300 ..< 470:
      for x in 20 ..< 340:
        if image[x, y].r < 90 and image[x, y].g < 90 and image[x, y].b < 90: inc words
    check words > 200
    let record = scene.state{"painting"}
    check record{"text"}{"title"}.getStr() == "The Long Table"
    check record{"text"}{"headlines"}.len == 2
    check record{"path"}.getStr().startsWith("ai-scenes/news-painted/")
    # The same day again: the painting it has, nothing asked or paid for.
    requests = @[]
    checkCovers(scene.draw())
    check requests.len == 0

  test "The news, painted: without a key a bare wall, and the placard says what to do":
    let scene = start("The news, painted", key = false)
    let image = scene.draw()
    check requests.len == 0
    check logged.len == 0
    # The wall, and the placard alone in its middle.
    check image[6, 6].r > 220 and image[6, 6].g > 215 and image[6, 6].b > 200 and image[6, 6].b < 235
    check image[400, 150].r < 240
    check image[400, 240].r > 245 and image[400, 240].b > 235
    check scene.state{"painting"}{"error"}.getStr() == "Add an OpenAI API key in Settings."

  test "The news, painted: a painting that failed is said on the placard and not tried again at once":
    let scene = start("The news, painted")
    openAiStatus = 500
    let image = scene.draw()
    check asked("/chat/completions") == 1
    check asked("/images/generations") == 0
    check image[6, 6].r > 220 and image[6, 6].b < 235
    check scene.state{"painting"}{"error"}.getStr() == "OpenAI said 500"
    requests = @[]
    discard scene.draw()
    check requests.len == 0

  test "Weather, painted: the place, its weather, one painting over the canvas, its card in the corner":
    let scene = start("Weather, painted")
    let image = scene.draw()
    check logged.len == 0
    check asked("geocoding-api.open-meteo.com") == 1
    check requests[0].url.endsWith("&name=Brussels")
    check asked("api.open-meteo.com/v1/forecast") == 1
    check asked("/images/generations") == 1
    check "Brussels, Belgium" in parseJson(requests[^1].body)["prompt"].getStr()
    checkCovers(image)
    # The card: dark, in the lower left, light words on it.
    check image[40, 455].r < 60 and image[40, 455].g < 70 and image[40, 455].b < 90
    var words = 0
    for y in 380 ..< 470:
      for x in 20 ..< 400:
        if image[x, y].r > 200 and image[x, y].g > 200 and image[x, y].b > 200: inc words
    check words > 100
    let record = scene.state{"painting"}
    check record{"text"}{"place"}.getStr() == "Brussels"
    check record{"text"}{"temperature"}.getInt() == 7
    requests = @[]
    checkCovers(scene.draw())
    check requests.len == 0

  test "Weather, painted: without a key the card is the page that says so":
    let scene = start("Weather, painted", key = false)
    let image = scene.draw()
    check requests.len == 0
    check image[6, 6].r > 245 and image[6, 6].g > 245 and image[6, 6].b > 245
    check image[790, 470].r > 245
    check scene.state{"painting"}{"error"}.getStr() == "Add an OpenAI API key in Settings."

  test "an ESP32 decodes the painting straight into the canvas and draws the card there":
    setSimulatedEmbedded(true)
    try:
      for name in ["The news, painted", "Weather, painted"]:
        let scene = start(name)
        let image = scene.draw()
        check logged.len == 0
        checkCovers(image)
        if name == "Weather, painted":
          check image[40, 455].r < 60 and image[40, 455].b < 90
        else:
          check image[30, 300].r > 240 and image[30, 300].b > 225
    finally:
      setSimulatedEmbedded(false)
