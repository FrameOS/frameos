## Unsplash image, Wikimedia Commons and OpenAI image are one app each: the
## catalog's app as a module, the scene's fields read from its state, the
## photo placed by the app and its caption drawn over it where it is. Through
## the interpreter, with the service and the download answered at the test
## seams: what each asks for, that the picture fills the canvas as the scene
## says, that the caption is a band over it and what the service said of the
## picture is in the scene's state, and that an ESP32 decodes the picture
## straight into the canvas and draws the caption there.

import std/[json, os, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../utils/app_images
import ../utils/http_client
import ../utils/image
import ../js_runtime/app_runtime
from ../utils/memory import setSimulatedEmbedded
import ./repo_scenes

const SamplesDir = "../repo/scenes/samples"

var
  requests: seq[tuple[url, httpMethod, body: string]]
  urls: seq[string]
  fits: seq[ScaledDecodeFit]
  intoTarget: seq[bool]
  logged: seq[string]

jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  requests.add (url, httpMethod, body)
  if url.startsWith("https://api.unsplash.com/"):
    return (200, $(%*{"id": "abc", "slug": "a-fox", "description": "A fox in the snow at first light",
      "alt_description": "fox", "urls": {"raw": "https://images.unsplash.com/photo-1?ixid=1"},
      "user": {"name": "A photographer", "username": "aphoto"}, "links": {"html": "https://unsplash.com/photos/abc"}}))
  if url.startsWith("https://commons.wikimedia.org/"):
    let info = %*{"thumburl": "https://upload.wikimedia.org/thumb/heron.jpg", "url": "https://upload.wikimedia.org/heron.jpg",
      "mime": "image/jpeg", "descriptionurl": "https://commons.wikimedia.org/wiki/File:Heron.jpg",
      "extmetadata": {"ImageDescription": {"value": "A grey heron <i>fishing</i> at dusk"},
        "Artist": {"value": "A photographer"}, "LicenseShortName": {"value": "CC BY-SA 4.0"}}}
    return (200, $(%*{"query": {"pages": [{"title": "File:Heron.jpg", "imageinfo": [info]}]}}))
  if url.startsWith("https://api.openai.com/"):
    return (200, $(%*{"data": [{"url": "https://images.openai.example/made.png",
      "revised_prompt": "Penguins grilling fish on an ice floe under northern lights"}]}))
  (404, "")

proc photo(): Image =
  ## A square where the canvas is not: red over green over blue, a quarter,
  ## a half, a quarter.
  result = newImage(400, 400)
  for y in 0 ..< 400:
    let color = if y < 100: rgba(230, 20, 20, 255) elif y < 300: rgba(20, 200, 20, 255) else: rgba(20, 20, 230, 255)
    for x in 0 ..< 400:
      result[x, y] = color

contextDownloadHook = proc(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  urls.add url
  fits.add fit
  intoTarget.add(not target.isNil)
  if target.isNil:
    return (photo(), "")
  scaleAndDrawImage(target, photo(), if fit == fitContain: "contain" elif fit == fitStretch: "stretch" else: "cover")
  (target, "")

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr().toLowerAscii(): logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc start(name: string, state = %*{}, renderScale = 0.0, keys = true): FrameScene =
  requests = @[]
  urls = @[]
  fits = @[]
  intoTarget = @[]
  logged = @[]
  let inputs = parseInterpretedSceneInputs($repoScenes(SamplesDir / name / "scenes.json"))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let settings = if keys: %*{"unsplash": {"accessKey": "unsplash-key"}, "openAI": {"apiKey": "sk-test"}} else: %*{}
  let config = FrameConfig(name: "photos", mode: "embedded", width: 800, height: 480, rotate: 0,
    scalingMode: "cover", debug: false, settings: settings, saveAssets: %*false, renderScale: renderScale)
  init(inputs[0].id, config, logger(config), state)

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc isRed(c: ColorRGBX): bool = c.r > 200 and c.g < 60 and c.b < 60
proc isGreen(c: ColorRGBX): bool = c.g > 170 and c.r < 60 and c.b < 60
proc isBlue(c: ColorRGBX): bool = c.b > 200 and c.r < 60 and c.g < 60
proc isBlack(c: ColorRGBX): bool = c.r < 12 and c.g < 12 and c.b < 12

proc checkCovers(image: Image, bottom = true) =
  # 400x400 over 800x480 is 800x800 with 160 rows off the top and the bottom:
  # 40 rows of red, 400 of green, 40 of blue.
  check image.width == 800 and image.height == 480
  check image[400, 16].isRed()
  check image[400, 80].isGreen()
  check image[20, 240].isGreen()
  check image[780, 240].isGreen()
  check image[400, 380].isGreen()
  if bottom:
    check image[400, 464].isBlue()
    check image[790, 470].isBlue()

proc checkBand(image: Image, top = 440) =
  ## A see-through black band along the bottom, from `top` at the latest, with
  ## light letters at its left: the photo shows through it, darker.
  let shaded = image[790, 474]
  check shaded.b > 50 and shaded.b < 130 and shaded.r < 30 and shaded.g < 30
  let above = image[790, top]
  check above.r < 30 and above.b < 130 and above.g < 110
  var letters = 0
  for y in top - 40 ..< 480:
    for x in 0 ..< 500:
      let c = image[x, y]
      if c.r > 200 and c.g > 200 and c.b > 200: inc letters
  check letters > 100

suite "the captioned photo samples are one app each":
  test "each is the scene's own app, with no nodes":
    for (name, key) in {"Unsplash image": "unsplashImage", "Wikimedia Commons": "wikimediaCommons",
        "OpenAI image": "generatedImage"}:
      let scene = repoScenes(SamplesDir / name / "scenes.json")[0]
      check scene["app"].getStr() == key
      check not scene.hasKey("nodes")
      check scene["apps"].len == 1

  test "Unsplash image: the search term, the panel's pixels, the photo under its description":
    let scene = start("Unsplash image")
    let image = scene.draw()
    check logged.len == 0
    check requests.len == 1
    check requests[0].url == "https://api.unsplash.com/photos/random/?orientation=landscape&query=nature"
    check urls == @["https://images.unsplash.com/photo-1?ixid=1&w=800&h=480&fit=crop&crop=faces,edges"]
    checkCovers(image, bottom = false)
    checkBand(image)
    check scene.state{"unsplashMetadata"}{"description"}.getStr() == "A fox in the snow at first light"
    check scene.state{"unsplashMetadata"}{"author"}.getStr() == "A photographer"

  test "Unsplash image: the scene's search term, and no band where it is turned off":
    let scene = start("Unsplash image", %*{"search": "red pandas", "showMetadata": false})
    checkCovers(scene.draw())
    check requests[0].url.endsWith("&query=red+pandas")

  test "Unsplash image: the band's side and colors are the scene's":
    let scene = start("Unsplash image", %*{"metadataVAlign": "top", "metadataBorderColor": "#ffffff",
      "metadataFontColor": "#000000"})
    let image = scene.draw()
    # A white band over the red at the top, the bottom left alone.
    check image[790, 6].r > 200 and image[790, 6].g > 130 and image[790, 6].b > 130
    check image[400, 464].isBlue()

  test "Unsplash image: at a render scale the photo asked for is the panel's size":
    let scene = start("Unsplash image", renderScale = 2.0)
    let image = scene.draw()
    check urls == @["https://images.unsplash.com/photo-1?ixid=1&w=800&h=480&fit=crop&crop=faces,edges"]
    checkCovers(image, bottom = false)
    checkBand(image)

  test "Unsplash image: without a key the scene says so":
    let scene = start("Unsplash image", keys = false)
    discard scene.draw()
    check requests.len == 0
    check logged.len > 0
    check "Please provide an Unsplash API key" in logged.join("\n")

  test "Wikimedia Commons: today's picture at the panel's width, its caption over it":
    let scene = start("Wikimedia Commons")
    let image = scene.draw()
    check logged.len == 0
    check requests.len == 1
    check "titles=Template%3APotd%2F" in requests[0].url
    check requests[0].url.endsWith("&iiurlwidth=800")
    check urls == @["https://upload.wikimedia.org/thumb/heron.jpg"]
    checkCovers(image, bottom = false)
    # Two lines: what it shows, then who made it and its licence.
    checkBand(image, top = 430)
    check scene.state{"wikimediaMetadata"}{"description"}.getStr() == "A grey heron fishing at dusk"
    check scene.state{"wikimediaMetadata"}{"license"}.getStr() == "CC BY-SA 4.0"

  test "Wikimedia Commons: the scene's mode and its image placement":
    let scene = start("Wikimedia Commons", %*{"mode": "randomImage", "placement": "contain", "showMetadata": false})
    let image = scene.draw()
    check "generator=random" in requests[0].url
    # 400x400 contained in 800x480 is 480x480 in the middle, the scene's black beside it.
    check image[80, 240].isBlack()
    check image[720, 240].isBlack()
    check image[400, 60].isRed()
    check image[400, 240].isGreen()
    check image[400, 420].isBlue()

  test "Wikimedia Commons: at a render scale the width asked for is the panel's":
    let scene = start("Wikimedia Commons", renderScale = 2.0)
    let image = scene.draw()
    check requests[0].url.endsWith("&iiurlwidth=800")
    checkCovers(image, bottom = false)
    checkBand(image, top = 430)

  test "OpenAI image: the scene's prompt, the image over the whole canvas":
    let scene = start("OpenAI image")
    let image = scene.draw()
    check logged.len == 0
    check requests.len == 1
    check requests[0].url == "https://api.openai.com/v1/images/generations"
    check requests[0].httpMethod == "POST"
    let body = parseJson(requests[0].body)
    check body["prompt"].getStr() == "Penguins having a winter barbecue"
    check body["size"].getStr() == "1536x1024"
    check urls == @["https://images.openai.example/made.png"]
    # The prompt is not shown unless asked for.
    checkCovers(image)
    check scene.state{"openaiImageMetadata"}{"generatedPrompt"}.getStr() ==
      "Penguins grilling fish on an ice floe under northern lights"

  test "OpenAI image: the prompt OpenAI wrote, in a band, when asked for":
    let scene = start("OpenAI image", %*{"prompt": "A lighthouse in a storm", "showPrompt": true})
    let image = scene.draw()
    check parseJson(requests[0].body)["prompt"].getStr() == "A lighthouse in a storm"
    checkCovers(image, bottom = false)
    checkBand(image)

  test "an ESP32 decodes each picture straight into the canvas and captions it there":
    setSimulatedEmbedded(true)
    try:
      for (name, state) in {"Unsplash image": %*{}, "Wikimedia Commons": %*{}, "OpenAI image": %*{"showPrompt": true}}:
        let scene = start(name, state)
        let image = scene.draw()
        check logged.len == 0
        check intoTarget == @[true]
        check fits == @[fitCover]
        checkCovers(image, bottom = false)
        checkBand(image, top = 430)
    finally:
      setSimulatedEmbedded(false)
