## The Split screen sample's five scenes are one app each: two gallery
## pictures, two texts with caret styling, and the grid that holds the four
## as `<Scene>`s where a Split node held them. Through the interpreter, the
## gallery answered at the download seam: that each cell is its scene drawn
## where the grid puts it (a picture decoded straight into its cell), that
## the grid's text reaches the cell that takes it, and that the rich text is
## read as the Text node read it and made smaller until it fits its canvas.

import std/[json, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../utils/app_images
import ../utils/image
import ../js_runtime/app_runtime
from ../utils/memory import setSimulatedEmbedded
import ./repo_scenes

const
  Sample = "../repo/scenes/samples/Split screen/scenes.json"
  Cute = "2521d06a-5eee-46fd-a41c-05a31a3e5f78"
  Masterpieces = "d7476571-7cd0-4da3-a398-462b95fe9e91"
  RichText = "f7ab833a-ac42-4d28-a978-2333612ba5f6"
  Overflow = "61d75907-f1d7-43da-9bf3-b59027c8262a"
  Grid = "386d1313-bae0-4bdf-837d-adb8dfc2c422"

var
  urls: seq[string]
  targets: seq[tuple[w, h: int, view: bool]]
  logged: seq[string]

contextDownloadHook = proc(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  ## The gallery's picture: red for one category, blue for the other.
  urls.add url
  let picture = newImage(400, 300)
  picture.fill(if "category=cute" in url: rgba(220, 30, 30, 255) else: rgba(30, 30, 220, 255))
  if target.isNil:
    targets.add (0, 0, false)
    return (picture, "")
  targets.add (target.width, target.height, target.isView)
  scaleAndDrawImage(target, picture, if fit == fitContain: "contain" elif fit == fitStretch: "stretch" else: "cover")
  (target, "")

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr().toLowerAscii(): logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc start(id: string, width = 800, height = 480, state = %*{}): FrameScene =
  urls = @[]
  targets = @[]
  logged = @[]
  let inputs = parseInterpretedSceneInputs($repoScenes(Sample))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for sceneId, exported in buildInterpretedScenes(inputs):
    uploaded[sceneId] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "split", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, assetsPath: "/tmp")
  init(id.SceneId, config, logger(config), state)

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

proc isRed(c: ColorRGBX): bool = c.r > 180 and c.g < 70 and c.b < 70
proc isBlue(c: ColorRGBX): bool = c.b > 180 and c.r < 70 and c.g < 70
proc isYellow(c: ColorRGBX): bool = c.r > 180 and c.g > 180 and c.b < 90
proc isGreen(c: ColorRGBX): bool = c.g > 180 and c.r < 90 and c.b < 90
proc isInk(c: ColorRGBX): bool = c.r > 90 and c.r < 170 and c.g < 40 and c.b < 40 # #8a0a0a
proc isLit(c: ColorRGBX): bool = c.r > 60 or c.g > 60 or c.b > 60

suite "the Split screen sample's scenes are one app each":
  test "each is the scene's own app, with no nodes":
    let scenes = repoScenes(Sample)
    check scenes.len == 5
    for scene in scenes:
      check scene{"nodes"}.isNil
      check scene{"edges"}.isNil
      check scene["apps"].hasKey(scene["app"].getStr())
    check scenes[4]["id"].getStr() == Grid
    # The grid names the four it holds, each a scene of this file.
    let grid = scenes[4]["apps"]["splitScreen"]["sources"]["app.tsx"].getStr()
    for id in [Cute, Overflow, RichText, Masterpieces]:
      check ("<Scene id=\"" & id & "\"") in grid

  test "the grid: four scenes in four cells, each drawn where the grid puts it":
    let scene = start(Grid, state = %*{"text": "^(40,#FFFF00)hello"})
    let image = scene.draw()
    check logged.len == 0
    # Margin 10, gap 10: cells of 385x225 at (10, 10), (405, 10), (10, 245), (405, 245).
    let
      cute = image.find(0, 0, 800, 480, isRed)
      masterpieces = image.find(0, 0, 800, 480, isBlue)
    check (cute.x0, cute.y0, cute.x1, cute.y1) == (10, 10, 394, 234)
    check (masterpieces.x0, masterpieces.y0, masterpieces.x1, masterpieces.y1) == (405, 245, 789, 469)
    check cute.count == 385 * 225
    check masterpieces.count == 385 * 225
    # Asked of the gallery at the cell's size. A host keeps each picture for
    # the scene's interval, so it is decoded by itself and drawn into the cell.
    check urls.len == 2
    for url in urls:
      check "width=385&height=225&fit=cover" in url
    for target in targets:
      check target == (0, 0, false)
    # Top right: the long text, in its two colors, inside its cell. The grid's
    # own text went to that scene, which has a text of its own and draws that.
    let
      big = image.find(395, 0, 800, 240, isYellow)
      small = image.find(395, 0, 800, 240, isGreen)
      lit = image.find(395, 0, 800, 240, isLit)
    check big.count > 100 and small.count > 20 and lit.count > 2000
    check lit.x0 >= 405 and lit.x1 <= 789 and lit.y0 >= 10 and lit.y1 <= 234
    # As big as fits: it fills most of its cell.
    check lit.y1 - lit.y0 > 140
    # Bottom left: the text the grid gives that cell, one yellow word in its middle.
    let word = image.find(0, 240, 400, 480, isYellow)
    check word.count > 500
    check word.x0 > 60 and word.x1 < 345 and word.y0 > 300 and word.y1 < 420
    check abs((word.x0 + word.x1) div 2 - 202) <= 6
    # Nothing between the cells or around them.
    check image.find(0, 0, 800, 10, isLit).count == 0
    check image.find(395, 0, 405, 480, isLit).count == 0
    check image.find(0, 235, 800, 245, isLit).count == 0

  test "the grid on an ESP32: the same four cells, the pictures decoded into the canvas":
    setSimulatedEmbedded(true)
    defer: setSimulatedEmbedded(false)
    let image = start(Grid).draw()
    check logged.len == 0
    check image.find(0, 0, 800, 480, isRed).count == 385 * 225
    check image.find(0, 0, 800, 480, isBlue).count == 385 * 225
    # Nothing kept there: each picture is decoded where its cell is.
    check targets.len == 2
    for target in targets:
      check target == (385, 225, true)

  test "on a round panel the grid's margin is a share of the glass":
    let scenes = repoScenes(Sample)
    let source = scenes[4]["apps"]["splitScreen"]["sources"]["app.tsx"].getStr()
    check "context.round === true" in source
    check "side * 0.04" in source

  test "rich text: sizes, colors, fonts and underlines as written, centered":
    let image = start(RichText).draw()
    check logged.len == 0
    let
      big = image.find(0, 0, 800, 480, isYellow)   # "This is a great day", 64 px
      small = image.find(0, 0, 800, 480, isGreen)  # the rest, 48 px
    check big.count > 3000 and small.count > 3000
    # The yellow words are the taller letters.
    check big.y0 < small.y0
    # Centered, inside the padding.
    check min(big.x0, small.x0) >= 10 and max(big.x1, small.x1) <= 789
    check abs((min(big.x0, small.x0) + max(big.x1, small.x1)) div 2 - 400) <= 12
    check abs((big.y0 + small.y1) div 2 - 240) <= 40
    # An underline: a row of green as long as a word, under the last line's words.
    var longest = 0
    for y in small.y0 .. small.y1:
      var run = 0
      for x in small.x0 .. small.x1:
        if isGreen(image[x, y]):
          inc run
          longest = max(longest, run)
        else:
          run = 0
    check longest > 80

  test "rich text with no styling is the node's own color and size":
    let image = start(RichText, state = %*{"text": "plain words"}).draw()
    let ink = image.find(0, 0, 800, 480, isInk)
    check ink.count > 400
    # 32 px letters: about a line of that tall, in the middle.
    check ink.y1 - ink.y0 in 18 .. 40
    check abs((ink.y0 + ink.y1) div 2 - 240) <= 12
    check image.find(0, 0, 800, 480, isYellow).count == 0

  test "rich text is made smaller until its longest word and all its lines fit":
    for (width, height) in [(800, 480), (480, 800), (240, 240), (160, 128)]:
      for id in [RichText, Overflow]:
        let image = start(id, width, height).draw()
        check logged.len == 0
        let lit = image.find(0, 0, width, height, isLit)
        check lit.count > 100
        # Inside the canvas with something of its padding left, on every side.
        check lit.x0 >= 4 and lit.y0 >= 4 and lit.x1 <= width - 5 and lit.y1 <= height - 5
        # And no smaller than it has to be: the long text fills most of its canvas.
        if id == Overflow:
          check lit.y1 - lit.y0 > height * 6 div 10
    # What a fit came to is kept: the next render is the same picture.
    block:
      let scene = start(Overflow, 240, 240)
      let first = scene.draw()
      let second = scene.draw()
      var differ = 0
      for y in 0 ..< 240:
        for x in 0 ..< 240:
          if first[x, y] != second[x, y]: inc differ
      check differ == 0
    # A text that fits is as big as it is written: one 64 px word.
    let image = start(RichText, state = %*{"text": "^(64,#FFFF00)bananas"}).draw()
    let word = image.find(0, 0, 800, 480, isYellow)
    check word.y1 - word.y0 in 30 .. 64
    check word.x1 - word.x0 in 200 .. 300

  test "a gallery cell alone is the gallery's scene: its picture over the whole canvas":
    for (id, pred) in [(Cute, isRed), (Masterpieces, isBlue)]:
      setSimulatedEmbedded(true)
      let image = start(id).draw()
      setSimulatedEmbedded(false)
      check logged.len == 0
      check urls.len == 1
      check "width=800&height=480&fit=cover" in urls[0]
      check (if id == Cute: "category=cute" else: "category=masterpieces") in urls[0]
      check image.find(0, 0, 800, 480, pred).count == 800 * 480
