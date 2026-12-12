## Message board, Haiku of the hour and Bird field journal are one app each:
## what a Text node wrote over the picture in outlined letters, the app draws
## itself, its letters outlined by the UI layer (`stroke-*`). Through the
## interpreter, with the services answered at the test seams and the pictures
## kept in a real assets folder: what is asked and how often, that the picture
## fills the canvas with the letters and the line around them over it, that a
## long message is made smaller until it fits, what the scene's state keeps,
## and what the panel says without a key.

import std/[base64, json, os, strutils, tables, times, unittest]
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
  unsplashStatus = 200
  pictures = 0
  streaming = false ## an ESP32's download: decoded as it arrives, no bytes kept

proc photo(mark = 0): Image =
  ## A green picture; `mark` makes another file of it.
  result = newImage(400, 300)
  result.fill(rgba(20, 170, 60, 255))
  if mark > 0:
    result[0, 0] = rgba(20, 170, 60 + mark.uint8, 255)

jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  requests.add (url, httpMethod, body)
  if url.startsWith("https://api.unsplash.com/"):
    if unsplashStatus != 200:
      return (unsplashStatus, """{"errors": ["Rate Limit Exceeded"]}""")
    return (200, $(%*{"id": "abc", "slug": "a-hill", "description": "A hill", "alt_description": "hill",
      "urls": {"raw": "https://images.unsplash.com/photo-1?ixid=1"}, "user": {"name": "A photographer"}}))
  if url == "https://api.openai.com/v1/chat/completions":
    return (200, $(%*{"choices": [{"message": {"content": "Four o'clock hush falls\nThe kettle hums to itself\nTea for two, or four"}}]}))
  if url == "https://api.openai.com/v1/images/generations":
    inc pictures
    return (200, $(%*{"data": [{"b64_json": encode(encodeImage(photo(pictures), PngFormat))}]}))
  (404, "")

contextDownloadHook = proc(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  urls.add url
  fits.add fit
  intoTarget.add(not target.isNil)
  let picture =
    if url.startsWith("data:"): decodeImage(decode(url[url.find(',') + 1 .. ^1]))
    else: photo()
  # A host has the file's bytes too, which is what an asset is saved from; an
  # ESP32 decodes the picture as it arrives and keeps none.
  let data = if streaming: "" else: encodeImage(picture, PngFormat)
  if target.isNil:
    return (picture, data)
  scaleAndDrawImage(target, picture, if fit == fitContain: "contain" elif fit == fitStretch: "stretch" else: "cover")
  (target, data)

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr().toLowerAscii(): logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

let assets = getTempDir() / "frameos-outlined-scenes-test"

proc start(name: string, state = %*{}, keys = true, wipe = true): FrameScene =
  requests = @[]
  urls = @[]
  fits = @[]
  intoTarget = @[]
  logged = @[]
  unsplashStatus = 200
  pictures = 0
  if wipe:
    removeDir(assets)
    createDir(assets)
  let inputs = parseInterpretedSceneInputs($repoScenes(SamplesDir / name / "scenes.json"))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let settings = if keys: %*{"unsplash": {"accessKey": "unsplash-key"}, "openAI": {"apiKey": "sk-test"}} else: %*{}
  let config = FrameConfig(name: "outlined", mode: "embedded", width: 800, height: 480, rotate: 0,
    scalingMode: "cover", debug: false, settings: settings, saveAssets: %*false, assetsPath: assets)
  init(inputs[0].id, config, logger(config), state)

var slept = 0.0

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  result = render(scene, context).copy()
  slept = context.nextSleep

proc isGreen(c: ColorRGBX): bool = c.g > 140 and c.r < 60 and c.b < 100
proc isBlue(c: ColorRGBX): bool = c.b > 200 and c.r < 60 and c.g < 60
proc isWhite(c: ColorRGBX): bool = c.r > 235 and c.g > 235 and c.b > 235
proc isBlack(c: ColorRGBX): bool = c.r < 20 and c.g < 20 and c.b < 20
proc isInk(c: ColorRGBX): bool = c.r < 70 and c.g < 70 and c.b < 70
proc isPaper(c: ColorRGBX): bool = c.r > 228 and c.g > 222 and c.b > 205 and c.b < 245

type Box = tuple[x0, y0, x1, y1, count: int]

proc find(image: Image, x0, y0, x1, y1: int, which: proc(c: ColorRGBX): bool): Box =
  ## Where the pixels `which` takes are, inside the rectangle given.
  result = (image.width, image.height, -1, -1, 0)
  for y in max(y0, 0) ..< min(y1, image.height):
    for x in max(x0, 0) ..< min(x1, image.width):
      if which(image[x, y]):
        result.x0 = min(result.x0, x)
        result.y0 = min(result.y0, y)
        result.x1 = max(result.x1, x)
        result.y1 = max(result.y1, y)
        inc result.count

proc files(dir: string): seq[string] =
  for path in walkDirRec(dir):
    result.add path.relativePath(assets)

suite "the samples with outlined letters are one app each":
  test "each is the scene's own app, with no nodes":
    for (name, key) in {"Message board": "messageBoard", "Haiku of the hour": "haiku",
        "Bird field journal": "birdJournal"}:
      let scene = repoScenes(SamplesDir / name / "scenes.json")[0]
      check scene["app"].getStr() == key
      check scene["apps"].len == 1
      check not scene.hasKey("nodes") and not scene.hasKey("edges")
      check "stroke-" in scene["apps"][key]["sources"]["app.tsx"].getStr()

  test "Message board: the message and the clock over the photo, white with a black line around them":
    let scene = start("Message board")
    let image = scene.draw()
    check logged.len == 0
    check requests.len == 1 and "query=nature" in requests[0].url
    check urls.len == 1 and "&w=800&h=480&fit=crop" in urls[0]
    check fits == @[fitCover]
    check image[30, 400].isGreen() and image[770, 30].isGreen() and image[770, 450].isGreen()
    # "Keep at it!" at 90 px in the middle, a 4 px line around its letters.
    let letters = image.find(120, 100, 800, 400, isWhite)
    let line = image.find(120, 100, 800, 400, isBlack)
    check letters.count > 3000 and line.count > 2000
    check letters.x0 > 150 and letters.x1 < 650 and letters.y0 > 150 and letters.y1 < 330
    check letters.x0 - line.x0 in 3 .. 5 and line.x1 - letters.x1 in 3 .. 5
    check letters.y0 - line.y0 in 3 .. 5 and line.y1 - letters.y1 in 3 .. 5
    # The clock in the corner, 24 px, a 2 px line.
    let clock = image.find(0, 0, 120, 60, isWhite)
    let around = image.find(0, 0, 120, 60, isBlack)
    check clock.count > 60 and around.count > 100
    check clock.x0 in 14 .. 22 and clock.y0 in 14 .. 26
    check clock.x0 - around.x0 in 1 .. 3

  test "Message board: a long message gets smaller letters until it fits":
    let scene = start("Message board", %*{"text": "Keep at it!\nYou are nearly there, and the rest is easy, " &
      "so do not stop now, whatever anyone says about it"})
    let image = scene.draw()
    check logged.len == 0
    let letters = image.find(0, 61, 800, 480, isWhite)
    check letters.count > 3000
    check letters.y0 > 61 or image.find(120, 0, 800, 61, isWhite).y0 >= 8
    check letters.y1 <= 472 and letters.x0 >= 8 and letters.x1 <= 792
    # Five rows or more: at 90 px they would be 540 px of a 480 px panel.
    check letters.y1 - image.find(120, 0, 800, 480, isWhite).y0 > 300

  test "Message board: without a key, or a photo, the message is on a plain page that says why":
    block noKey:
      let scene = start("Message board", keys = false)
      let image = scene.draw()
      check logged.len == 0
      check requests.len == 0 and urls.len == 0
      check not image[30, 400].isGreen()
      check image[30, 400].b > image[30, 400].r and image[30, 400].r < 60
      check image.find(120, 100, 800, 400, isWhite).count > 3000
      # The note along the bottom, in the page's light grey.
      check image.find(100, 430, 700, 475, proc(c: ColorRGBX): bool = c.r > 170 and c.g > 180 and c.b > 190).count > 100
    block noPhoto:
      let scene = start("Message board")
      unsplashStatus = 500
      let image = scene.draw()
      check requests.len == 1 and urls.len == 0
      check logged.len == 1 and "Message board" in logged[0]
      check not image[30, 400].isGreen()
      check image.find(120, 100, 800, 400, isWhite).count > 3000

  test "Haiku of the hour: asked once an hour, the text over its picture, both kept":
    let scene = start("Haiku of the hour")
    let image = scene.draw()
    check logged.len == 0
    check requests.len == 2
    # The text first: about this hour, the way the scene asks.
    check requests[0].url.endsWith("/chat/completions")
    let chat = parseJson(requests[0].body)
    let system = chat["messages"][0]["content"].getStr()
    check system.startsWith("Generate the following plain text (no quotes) based on the current hour")
    check "Use the 24h format of the hour as a word in the text: " in system
    check system.endsWith("Use calendar seasonality for: the northern hemisphere")
    check chat["messages"][1]["content"].getStr().startsWith("Generate: A witty and punny Haiku")
    # Then the picture, from the text.
    check requests[1].url.endsWith("/images/generations")
    let prompt = parseJson(requests[1].body)["prompt"].getStr()
    check prompt.startsWith("Generate an abstract full screen background image")
    check prompt.endsWith("Four o'clock hush falls\nThe kettle hums to itself\nTea for two, or four")
    check fits == @[fitCover]
    check image[10, 10].isGreen() and image[790, 470].isGreen()
    let letters = image.find(0, 0, 800, 480, isWhite)
    let line = image.find(0, 0, 800, 480, isBlack)
    check letters.count > 4000 and line.count > 4000
    check letters.y0 >= 8 and letters.y1 <= 472 and letters.x0 >= 8 and letters.x1 <= 792
    check letters.x0 - line.x0 in 1 .. 3 and line.y1 - letters.y1 in 1 .. 3
    # What is kept: the text and the hour in the scene's state, the picture in the assets.
    check scene.state["reply"].getStr().startsWith("Four o'clock hush falls")
    let stamp = scene.state["haiku"]["hour"].getStr()
    check stamp.len > 0 and (stamp & ":00.") in system
    let picture = scene.state["haiku"]["picture"].getStr()
    check picture.startsWith("saved/haiku/") and fileExists(assets / picture)
    check files(assets) == @[picture]
    # The frame sleeps to the hour's end.
    check slept > 0 and slept <= 3601

    # A render in the same hour asks nothing and shows the same.
    let again = scene.draw()
    if scene.state["haiku"]["hour"].getStr() == stamp:
      check requests.len == 2
      check again.find(0, 0, 800, 480, isWhite).count == letters.count
      check again[10, 10].isGreen()

    # The next hour's: asked again, and the picture of the hour before goes.
    scene.state["haiku"] = %*{"hour": "Sunday, 2026-01-04 03", "picture": picture}
    discard scene.draw()
    check logged.len == 0
    check requests.len == 4
    let next = scene.state["haiku"]["picture"].getStr()
    check next != picture and next.startsWith("saved/haiku/")
    check files(assets) == @[next]
    check scene.state["haiku"]["hour"].getStr() != "Sunday, 2026-01-04 03"

  test "Haiku of the hour: without a key the panel says so and nothing is kept":
    let scene = start("Haiku of the hour", keys = false)
    discard scene.draw()
    check requests.len == 0
    check logged.len > 0
    check "Please provide an OpenAI API key in the settings." in logged.join(" ")
    check files(assets).len == 0

  test "Bird field journal: the caption over its plate, the paper's color around the letters":
    createDir(assets)
    let now = epochTime() * 1000
    let state = %*{"latitude": "50.85", "longitude": "4.35", "birdJournal": {"species": {"1": {"taxonId": 1,
      "name": "Erithacus rubecula", "commonName": "European Robin", "firstSeen": "2026-12-01", "sightings": 3,
      "attempts": 1, "plate": "birdJournal/robin.png", "photos": []}}, "cursor": 0, "lastPollAt": now, "lastDrawAt": now}}
    proc plate() =
      # A blue plate, upright: on a wide panel the page shows beside it.
      let picture = newImage(300, 480)
      picture.fill(rgba(20, 20, 230, 255))
      createDir(assets / "birdJournal")
      writeFile(assets / "birdJournal" / "robin.png", encodeImage(picture, PngFormat))
    for embedded in [false, true]:
      setSimulatedEmbedded(embedded)
      try:
        let scene = start("Bird field journal", state)
        plate()
        let image = scene.draw()
        check logged.len == 0
        check requests.len == 0
        # The whole plate in the middle, the page beside it.
        check image[400, 300].isBlue() and image[260, 470].isBlue() and image[540, 470].isBlue()
        check image[100, 300].isPaper() and image[700, 300].isPaper()
        # Its caption along the top, in ink, with paper around the letters where the plate is.
        check scene.state["birdCaption"].getStr() == "European Robin · Erithacus rubecula · 3 sightings in 7 days · 1/1"
        let ink = image.find(0, 0, 800, 60, isInk)
        check ink.count > 400 and ink.y0 in 8 .. 24 and ink.x0 > 60 and ink.x1 < 740
        check image.find(260, 0, 540, 60, isPaper).count > 300
        check image.find(0, 60, 800, 480, isInk).count == 0
      finally:
        setSimulatedEmbedded(false)

  test "Bird field journal: with no plate the page says what it waits for, in its middle":
    let scene = start("Bird field journal")
    let image = scene.draw()
    check logged.len == 0
    check requests.len == 0
    check image[10, 10].isPaper() and image[790, 470].isPaper()
    check scene.state["birdCaption"].getStr().startsWith("Bird field journal\nset a latitude and longitude")
    let ink = image.find(0, 0, 800, 480, isInk)
    check ink.count > 1500
    check ink.y0 > 150 and ink.y1 < 330 and ink.x0 > 120 and ink.x1 < 680

  test "an ESP32 decodes the photo straight into the canvas and letters it there":
    setSimulatedEmbedded(true)
    streaming = true
    try:
      block board:
        let scene = start("Message board")
        let image = scene.draw()
        check logged.len == 0
        check intoTarget == @[true] and fits == @[fitCover]
        check image[30, 400].isGreen()
        check image.find(120, 100, 800, 400, isWhite).count > 3000
        check image.find(120, 100, 800, 400, isBlack).count > 2000
      block haiku:
        let scene = start("Haiku of the hour")
        let image = scene.draw()
        check logged.len == 0
        check intoTarget == @[true] and fits == @[fitCover]
        check image[10, 10].isGreen()
        check image.find(0, 0, 800, 480, isWhite).count > 4000
        # No file comes with a picture decoded as it arrives: none is kept.
        check scene.state["haiku"]["picture"].getStr() == ""
        check files(assets).len == 0
    finally:
      setSimulatedEmbedded(false)
      streaming = false
