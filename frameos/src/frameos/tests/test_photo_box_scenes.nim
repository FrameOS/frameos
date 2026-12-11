## Five samples that were a Split node around a picture and what is said of
## it are one app each: XKCD (the comic over or beside its title text), Split
## agenda (a calendar's days beside a gallery photo) and Story, Word and Tarot
## of the day (the day's picture beside its page). Through the interpreter,
## the network answered at the test seams: that the picture goes in its
## rectangle of the canvas (`box`, decoded straight into it where a runtime
## decodes into a target), that the rest is drawn on the same canvas around
## it, and what each shows when the picture or its words do not come.

import std/[json, os, strutils, tables, times, unittest]
import pixie
import ../interpreter
import ../types
import ../utils/app_images
import ../utils/image
import ../js_runtime/app_runtime
from ../utils/memory import setSimulatedEmbedded
import ./repo_scenes

const Samples = "../repo/scenes/samples/"

let assetsDir = getTempDir() / "frameos-test-photo-box-scenes"

var
  asDevice = true                ## the download decodes into its target, as an ESP32's does
  downloads: seq[string]
  targets: seq[tuple[w, h: int, view: bool, fit: ScaledDecodeFit]]
  requests: seq[string]
  replies: Table[string, tuple[code: int, body: string]]
  logged: seq[string]
  photoSize = (400, 300)

proc isBlue(c: ColorRGBX): bool = c.b > 180 and c.r < 70 and c.g < 70
proc isMagenta(c: ColorRGBX): bool = c.r > 180 and c.b > 180 and c.g < 70
proc isDark(c: ColorRGBX): bool = c.r < 100 and c.g < 100 and c.b < 100
proc isRedInk(c: ColorRGBX): bool = c.r > 200 and c.g < 60 and c.b < 60
proc isWhite(c: ColorRGBX): bool = c.r > 245 and c.g > 245 and c.b > 245
proc luma(c: ColorRGBX): int = (c.r.int * 3 + c.g.int * 6 + c.b.int) div 10

proc onGround(ground: ColorRGBX): proc(c: ColorRGBX): bool =
  ## What stands out from a page's ground: its words, dark on light or light on dark.
  result = proc(c: ColorRGBX): bool = abs(luma(c) - luma(ground)) > 70

contextDownloadHook = proc(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  ## A picture of one blue, `photoSize` large. Decoded into a target it is
  ## there in whole pixels, as a device's decoders leave it: all of the target
  ## under cover, the picture's shape in its middle under contain.
  downloads.add url
  if "missing" in url:
    return (nil, "")
  let blue = rgba(30, 30, 220, 255)
  if target.isNil or not asDevice:
    targets.add (if target.isNil: (0, 0, false, fit) else: (target.width, target.height, target.isView, fit))
    let picture = newImage(photoSize[0], photoSize[1])
    picture.fill(blue)
    return (picture, "")
  targets.add (target.width, target.height, target.isView, fit)
  var (w, h) = (target.width, target.height)
  if fit == fitContain:
    let scale = min(target.width / photoSize[0], target.height / photoSize[1])
    w = min(target.width, int(photoSize[0].float * scale + 0.5))
    h = min(target.height, int(photoSize[1].float * scale + 0.5))
  let picture = newImage(w, h)
  picture.fill(blue)
  target.draw(picture, translate(vec2(((target.width - w) div 2).float32, ((target.height - h) div 2).float32)),
    OverwriteBlend)
  (target, "")

jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[(string, string)]): (int, string) {.gcsafe.} =
  {.cast(gcsafe).}:
    requests.add url
    for part, reply in replies.pairs:
      if part in url:
        return (reply.code, reply.body)
    (404, "{}")

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr().toLowerAscii(): logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc rewritten(sample: string, change: proc(source: string): string): string =
  ## The sample's scenes with every source file of its app changed.
  let scenes = repoScenes(Samples & sample & "/scenes.json")
  let sources = scenes[0]["apps"][scenes[0]["app"].getStr()]["sources"]
  for name in ["app.tsx", "ai.ts"]:
    if sources.hasKey(name):
      sources[name] = %change(sources[name].getStr())
  $scenes

proc asBefore(sample: string): string =
  ## As a runtime before 2026.12.3 runs it: no picture in a box. The apps ask
  ## whether `frameos.measure` is there, which came with it.
  var asked = 0
  result = rewritten(sample, proc(source: string): string =
    asked += source.count("typeof frameos.measure === 'function'") + source.count("typeof frameos.measure !== 'function'")
    source.replace("typeof frameos.measure === 'function'", "false").replace("typeof frameos.measure !== 'function'", "true"))
  doAssert asked == 1, sample & " asks once whether a picture can go in a box"

proc start(sample: string, width = 800, height = 480, state = %*{}, settings = %*{}, device = "",
    scenes = ""): FrameScene =
  downloads = @[]
  targets = @[]
  requests = @[]
  logged = @[]
  let inputs = parseInterpretedSceneInputs(if scenes == "": $repoScenes(Samples & sample & "/scenes.json") else: scenes)
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for sceneId, exported in buildInterpretedScenes(inputs):
    uploaded[sceneId] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "box", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: settings, saveAssets: %*false, assetsPath: assetsDir,
    device: device)
  init(inputs[0].id, config, logger(config), state)

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

type Box = tuple[x0, y0, x1, y1, count: int]

proc find(image: Image, x0, y0, x1, y1: int, pred: proc(c: ColorRGBX): bool): Box =
  ## The box around the pixels of a rectangle that `pred` takes, and how many.
  result = (image.width, image.height, -1, -1, 0)
  for y in max(y0, 0) ..< min(y1, image.height):
    for x in max(x0, 0) ..< min(x1, image.width):
      if pred(image[x, y]):
        result.x0 = min(result.x0, x)
        result.y0 = min(result.y0, y)
        result.x1 = max(result.x1, x)
        result.y1 = max(result.y1, y)
        inc result.count

proc all(image: Image, pred: proc(c: ColorRGBX): bool): Box =
  image.find(0, 0, image.width, image.height, pred)

# --- XKCD -------------------------------------------------------------------

const
  Comic = "https://imgs.xkcd.com/comics/rubber_ducks.png"
  Alt = "I spent six months studying the migratory patterns of rubber ducks before someone pointed out " &
    "that they are, in fact, bath toys."

proc pngHead(width, height: int): string =
  ## The first bytes of a PNG of that size: what the app reads its size from.
  result = "\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"
  for value in [width, height]:
    for shift in [24, 16, 8, 0]:
      result.add char((value shr shift) and 0xff)

proc xkcdAnswers(width, height: int) =
  photoSize = (width, height)
  replies = {
    "info.0.json": (200, $(%*{"num": 3999, "safe_title": "Rubber Ducks", "title": "Rubber Ducks", "img": Comic,
      "alt": Alt})),
    "imgs.xkcd.com": (200, pngHead(width, height)),
  }.toTable

# --- Split agenda -----------------------------------------------------------

proc calendar(): string =
  ## Two events today and one tomorrow, at UTC.
  let today = now().utc
  proc day(offset: int): string = (today + initDuration(days = offset)).format("yyyyMMdd")
  result = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nX-WR-TIMEZONE:UTC\r\n"
  for i, event in [(day(0) & "T000100Z", day(0) & "T000200Z", "Stand-up"),
      (day(0) & "T235700Z", day(0) & "T235800Z", "Lunch with Ada"),
      (day(1) & "T080000Z", day(1) & "T170000Z", "Workshop")]:
    result.add "BEGIN:VEVENT\r\nUID:" & $i & "@test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:" & event[0] &
      "\r\nDTEND:" & event[1] & "\r\nSUMMARY:" & event[2] & "\r\nEND:VEVENT\r\n"
  result.add "END:VCALENDAR\r\n"

const Calendar = "https://calendar.test/cal.ics"

# --- Story, Word and Tarot of the day ----------------------------------------

type Daily = tuple[sample, field, folder: string, share: float, text: JsonNode]

let dailies: seq[Daily] = @[
  ("Story of the day", "chapter", "ai-scenes/story-of-the-day", 0.5, %*{"storyTitle": "The Lighthouse Cat",
    "chapterTitle": "A Light Goes Out", "text": "Marigold had kept the lighthouse for eleven winters.\n\nThe cat was already at the stairs.",
    "summary": "Marigold keeps a lighthouse.", "chapter": 2, "total": 7}),
  ("Word of the day", "word", "ai-scenes/word-of-the-day", 0.4, %*{"word": "petrichor", "pronunciation": "PET-rih-kor",
    "partOfSpeech": "noun", "language": "", "definition": "The earthy smell that rises when rain falls on dry ground.",
    "origin": "Coined in 1964 from Greek petra, stone, and ichor.", "example": "The first drops brought a wave of petrichor.",
    "recent": ["petrichor"]}),
  ("Tarot of the day", "reading", "ai-scenes/tarot-of-the-day", 0.4, %*{"card": "The Star", "reversed": false,
    "keywords": ["hope", "renewal", "calm"], "reading": "The Star arrives like a clear night after a storm."}),
]

let Key = %*{"openAI": {"apiKey": "sk-test"}}

proc today(): string = now().format("yyyy-MM-dd")

proc painted(daily: Daily): JsonNode =
  ## The scene's state with today's picture made: a magenta file in the
  ## scene's own folder, and the record that names it.
  let path = daily.folder & "/" & today() & ".jpg"
  createDir(assetsDir / daily.folder)
  let picture = newImage(300, 200)
  picture.fill(rgba(220, 30, 220, 255))
  writeFile(assetsDir / path, encodeImage(picture, PngFormat))
  %*{daily.field: {"key": today(), "path": path, "text": daily.text}}

suite "a picture in a box of the canvas, the rest drawn around it":
  teardown:
    setSimulatedEmbedded(false)
    asDevice = true
    replies.clear()

  test "each of the five is the scene's own app, with no nodes":
    for sample in ["XKCD", "Split agenda", "Story of the day", "Word of the day", "Tarot of the day"]:
      let scenes = repoScenes(Samples & sample & "/scenes.json")
      check scenes.len == 1
      let scene = scenes[0]
      check scene{"nodes"}.isNil
      check scene{"edges"}.isNil
      check scene["apps"].len == 1
      let app = scene["apps"][scene["app"].getStr()]
      # A scene's own app is a data app: one that says "render" draws nothing.
      check app["category"].getStr() == "data"
      check parseJson(app["sources"]["config.json"].getStr())["category"].getStr() == "data"
      var boxed = false
      for name, source in app["sources"].pairs:
        if "box" in source.getStr() and ("fetchImage(" in source.getStr() or "loadAssetImage(" in source.getStr()):
          boxed = true
      check boxed

  test "XKCD: the comic decoded into a box of its own shape, its title text under it":
    setSimulatedEmbedded(true)
    xkcdAnswers(740, 280)
    let scene = start("XKCD")
    let image = scene.draw()
    check logged.len == 0
    check downloads == @[Comic]
    check targets.len == 1
    let target = targets[0]
    # A view of the canvas of the comic's own shape, to the pixel: contain
    # leaves nothing bare to speak of.
    check target.view
    check target.fit == fitContain
    check abs(target.h - int(target.w.float * 280 / 740 + 0.5)) <= 1
    let comic = image.all(isBlue)
    check abs(comic.x1 - comic.x0 + 1 - target.w) <= 1
    check abs(comic.y1 - comic.y0 + 1 - target.h) <= 1
    check comic.count == (comic.x1 - comic.x0 + 1) * (comic.y1 - comic.y0 + 1)
    # As wide as the panel's margins leave it, in the middle.
    check target.w > 700
    check abs(comic.x0 - (799 - comic.x1)) <= 1
    # The title text in black on the scene's white, under the comic and inside the panel.
    let text = image.all(isDark)
    check text.count > 400
    check text.y0 > comic.y1
    check text.x0 >= 0 and text.x1 <= 799 and text.y1 <= 479
    check image[2, 2].isWhite()
    # Asked of xkcd.com once, and the comic's size read from its first bytes once.
    check requests.len == 2
    # The next render asks which comic is newest and nothing of its size.
    discard scene.draw()
    check requests.len == 3
    check requests[2].endsWith("info.0.json")

  test "XKCD: a host places the comic in the same box":
    xkcdAnswers(740, 280)
    asDevice = false
    let placed = start("XKCD").draw()
    let onHost = placed.all(isBlue)
    setSimulatedEmbedded(true)
    asDevice = true
    let decoded = start("XKCD").draw()
    let onDevice = decoded.all(isBlue)
    # To a pixel: a host scales smoothly, and an edge may share its pixel with the page.
    check abs(onHost.x0 - onDevice.x0) <= 1 and abs(onHost.x1 - onDevice.x1) <= 1
    check abs(onHost.y0 - onDevice.y0) <= 1 and abs(onHost.y1 - onDevice.y1) <= 1
    check onHost.count > 200_000

  test "XKCD: a tall comic on a wide panel has its text beside it":
    setSimulatedEmbedded(true)
    xkcdAnswers(420, 900)
    let image = start("XKCD").draw()
    let comic = image.all(isBlue)
    let text = image.all(isDark)
    check comic.count > 0 and text.count > 400
    check text.x0 > comic.x1
    check comic.y1 - comic.y0 > 400

  test "XKCD: without xkcd.com it shows the comic it knew, or says it cannot be reached":
    setSimulatedEmbedded(true)
    photoSize = (740, 280)
    replies = {"info.0.json": (500, "")}.toTable
    let known = %*{"comic": {"num": 3998, "title": "Before", "alt": Alt, "img": Comic, "width": 740, "height": 280}}
    let image = start("XKCD", state = known).draw()
    check downloads == @[Comic]
    check image.all(isBlue).count > 100_000
    # None known: a note in the middle, no picture asked for.
    let bare = start("XKCD").draw()
    check downloads.len == 0
    let note = bare.all(isDark)
    check note.count > 200
    check abs((note.x0 + note.x1) div 2 - 400) < 20
    check abs((note.y0 + note.y1) div 2 - 240) < 20

  test "XKCD: a comic that does not come leaves its title text as the page":
    setSimulatedEmbedded(true)
    xkcdAnswers(740, 280)
    replies["info.0.json"] = (200, $(%*{"num": 4000, "safe_title": "Gone", "alt": Alt,
      "img": "https://imgs.xkcd.com/comics/missing.png"}))
    let image = start("XKCD").draw()
    check downloads.len == 1
    check image.all(isBlue).count == 0
    check image.all(isDark).count > 400
    check image[2, 2].isWhite()

  test "Split agenda: the calendar's days left, the photo decoded into the right half":
    setSimulatedEmbedded(true)
    replies = {"cal.ics": (200, calendar())}.toTable
    let image = start("Split agenda", state = %*{"iCalURL": Calendar}).draw()
    check logged.len == 0
    check requests == @[Calendar]
    check downloads.len == 1
    check "category=cute&width=400&height=480&fit=cover&format=jpg" in downloads[0]
    check targets == @[(400, 480, true, fitCover)]
    let photo = image.all(isBlue)
    check (photo.x0, photo.y0, photo.x1, photo.y1, photo.count) == (400, 0, 799, 479, 400 * 480)
    # The agenda on white: black titles and summaries, the times in red, from the top left.
    check image[2, 2].isWhite() and image[397, 477].isWhite()
    let
      ink = image.find(0, 0, 400, 480, isDark)
      times = image.find(0, 0, 400, 480, isRedInk)
    check ink.count > 1500 and times.count > 150
    check ink.x0 >= 10 and ink.x0 < 20 and ink.y0 < 40
    check ink.x1 < 400 and times.x1 < 400
    # Today's title, then its events: the first time is under the title.
    check times.y0 > ink.y0 + 40

  test "Split agenda: a tall panel has the agenda over the photo":
    setSimulatedEmbedded(true)
    replies = {"cal.ics": (200, calendar())}.toTable
    let image = start("Split agenda", 480, 800, state = %*{"iCalURL": Calendar}).draw()
    check targets == @[(480, 400, true, fitCover)]
    check "width=480&height=400" in downloads[0]
    let photo = image.all(isBlue)
    check (photo.x0, photo.y0, photo.x1, photo.y1) == (0, 400, 479, 799)
    check image.find(0, 0, 480, 400, isDark).count > 1000

  test "Split agenda: a host keeps the photo fifteen minutes":
    replies = {"cal.ics": (200, calendar())}.toTable
    let scene = start("Split agenda", state = %*{"iCalURL": Calendar})
    let first = scene.draw()
    # Kept: decoded by itself, not into the canvas.
    check targets == @[(0, 0, false, fitCover)]
    check first.all(isBlue).count == 400 * 480
    let second = scene.draw()
    check downloads.len == 1
    check second.all(isBlue).count == 400 * 480
    # The calendar is asked for once in fifteen minutes too.
    check requests == @[Calendar]

  test "Split agenda: without a calendar it asks for one, the photo beside it":
    setSimulatedEmbedded(true)
    let image = start("Split agenda").draw()
    check requests.len == 0
    check image.all(isBlue).count == 400 * 480
    let hint = image.find(0, 0, 400, 480, isDark)
    check hint.count > 300
    check image.find(0, 0, 400, 480, isRedInk).count == 0
    # In the middle of its half.
    check abs((hint.x0 + hint.x1) div 2 - 200) < 15
    check abs((hint.y0 + hint.y1) div 2 - 240) < 15

  test "Split agenda: a photo that does not come leaves its half the scene's black":
    setSimulatedEmbedded(true)
    replies = {"cal.ics": (200, calendar())}.toTable
    check repoScenes(Samples & "Split agenda/scenes.json")[0]["settings"]["backgroundColor"].getStr() == "#000000"
    # The download seam answers nothing for a URL that says "missing".
    var named = 0
    let scenes = rewritten("Split agenda", proc(source: string): string =
      named += source.count("const GALLERY = 'cute'")
      source.replace("const GALLERY = 'cute'", "const GALLERY = 'missing'"))
    check named == 1
    let image = start("Split agenda", state = %*{"iCalURL": Calendar}, scenes = scenes).draw()
    check downloads.len == 1
    check image.all(isBlue).count == 0
    check image.find(0, 0, 400, 480, isDark).count > 1500
    check image.find(400, 0, 800, 480, isDark).count == 400 * 480

  test "Split agenda: on a round panel the lines follow the glass":
    setSimulatedEmbedded(true)
    replies = {"cal.ics": (200, calendar())}.toTable
    let image = start("Split agenda", 466, 466, state = %*{"iCalURL": Calendar},
      device = "amoled.co5300_466x466").draw()
    check targets == @[(233, 466, true, fitCover)]
    var ink, outside = 0
    var right = 0
    for y in 0 ..< 466:
      for x in 0 ..< 233:
        if image[x, y].isDark() or image[x, y].isRedInk():
          inc ink
          right = max(right, x)
          let (dx, dy) = (x - 233, y - 233)
          if dx * dx + dy * dy > 229 * 229:
            inc outside
    check ink > 1000
    # Every letter inside the circle, and the lines set against the split.
    check outside == 0
    check right > 205 and right < 233

  test "a runtime before 2026.12.3 keeps the picture and draws the same page":
    # XKCD: the comic kept and drawn as an <img> where its box is, the text where it was.
    setSimulatedEmbedded(true)
    xkcdAnswers(740, 280)
    let boxed = start("XKCD").draw()
    let kept = start("XKCD", scenes = asBefore("XKCD")).draw()
    check targets == @[(0, 0, false, fitCover)]
    let (inBox, asImg) = (boxed.all(isBlue), kept.all(isBlue))
    check abs(inBox.x0 - asImg.x0) <= 1 and abs(inBox.x1 - asImg.x1) <= 1
    check abs(inBox.y0 - asImg.y0) <= 1 and abs(inBox.y1 - asImg.y1) <= 1
    let (words, wordsKept) = (boxed.all(isDark), kept.all(isDark))
    check (words.x0, words.y0, words.x1, words.y1) == (wordsKept.x0, wordsKept.y0, wordsKept.x1, wordsKept.y1)
    # Split agenda on an ESP32: a photo kept, as on a host.
    replies = {"cal.ics": (200, calendar())}.toTable
    let agenda = start("Split agenda", state = %*{"iCalURL": Calendar}, scenes = asBefore("Split agenda")).draw()
    check targets == @[(0, 0, false, fitCover)]
    check agenda.all(isBlue).count == 400 * 480
    check agenda.find(0, 0, 400, 480, isDark).count > 1500
    # The day's picture, kept at its part's size, and its page beside it.
    for daily in dailies:
      let width = int(800 * daily.share + 0.5)
      let scene = start(daily.sample, state = painted(daily), settings = Key, scenes = asBefore(daily.sample))
      for round in 0 .. 9:
        # One picture kept at a time: the tenth render draws as the first.
        let image = scene.draw()
        let picture = image.all(isMagenta)
        check (picture.x0, picture.y0, picture.x1, picture.y1, picture.count) == (0, 0, width - 1, 479, width * 480)
        check image.find(width, 0, 800, 480, onGround(image[797, 2])).count > 1000
      check logged.len == 0

  for daily in dailies:
    test daily.sample & ": without a key it says where the key goes, on the whole panel":
      let image = start(daily.sample, state = painted(daily)).draw()
      check logged.len == 0
      check requests.len == 0
      check image.all(isMagenta).count == 0
      # The scene's name across the middle of the panel, over both parts.
      let said = image.find(0, 200, 800, 320, onGround(image[2, 2]))
      check said.count > 1500
      check said.x0 < 330 and said.x1 > 470

    test daily.sample & ": the day's picture in its part of the canvas, its page beside it":
      setSimulatedEmbedded(true)
      let width = int(800 * daily.share + 0.5)
      let image = start(daily.sample, state = painted(daily), settings = Key).draw()
      check logged.len == 0
      # Already painted today: nothing is asked of OpenAI.
      check requests.len == 0
      let picture = image.all(isMagenta)
      check (picture.x0, picture.y0, picture.x1, picture.y1, picture.count) == (0, 0, width - 1, 479, width * 480)
      # The page: its ground at its corner, and its words on it.
      let words = image.find(width, 0, 800, 480, onGround(image[797, 2]))
      check words.count > 1000
      check words.x0 > width

    test daily.sample & ": on a tall panel the picture is over the page":
      let image = start(daily.sample, 480, 800, state = painted(daily), settings = Key).draw()
      let picture = image.all(isMagenta)
      check (picture.x0, picture.y0, picture.x1, picture.y1, picture.count) == (0, 0, 479, 399, 480 * 400)
      check image.find(0, 400, 480, 800, onGround(image[477, 797])).count > 1000

    test daily.sample & ": a failed attempt says why where the picture goes, and waits":
      let failed = %*{daily.field: {"key": today(), "path": "", "text": nil, "error": "OpenAI said 429",
        "triedAt": int(epochTime() * 1000)}}
      let image = start(daily.sample, state = failed, settings = Key).draw()
      # Half an hour before another attempt is paid for.
      check requests.len == 0
      check image.all(isMagenta).count == 0
      let width = int(800 * daily.share + 0.5)
      let why = image.find(0, 0, width, 480, onGround(image[2, 2]))
      check why.count > 60
      check abs((why.x0 + why.x1) div 2 - width div 2) < 20
      check abs((why.y0 + why.y1) div 2 - 240) < 20
