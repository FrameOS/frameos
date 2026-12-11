## The gallery scenes (repo/scenes/gallery) are one app each: a copy of
## repo/apps/image/frameOSGallery that is the scene. Through the interpreter,
## the download answered at the test seam: what each asks the gallery for, that
## its picture fills the canvas cropped to its shape, that a frame which stays
## awake holds the picture for the scene's interval and a tap asks for the
## next, and that an ESP32 decodes each render's picture straight into the
## canvas and holds none.

import std/[algorithm, json, os, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../utils/app_images
import ../utils/image
from ../utils/memory import setSimulatedEmbedded
import ./repo_scenes

const GalleryDir = "../repo/scenes/gallery"

const Categories = {
  "Abstract Architecture": "building-art-styles",
  "Cuteness Overload": "cute",
  "CyberPunk EU": "cyberpunk-europe",
  "Low Poly Animals": "low-poly-animals",
  "Made in Space": "space-gallery",
  "Masterpieces": "masterpieces",
}

var
  urls: seq[string]
  fits: seq[ScaledDecodeFit]
  intoTarget: seq[bool]

proc photo(): Image =
  ## A square where the canvas is not: red over green over blue, a quarter,
  ## a half, a quarter.
  result = newImage(400, 400)
  for y in 0 ..< 400:
    let color = if y < 100: rgba(230, 20, 20, 255) elif y < 300: rgba(20, 200, 20, 255) else: rgba(20, 20, 230, 255)
    for x in 0 ..< 400:
      result[x, y] = color

proc stubDownload(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  urls.add url
  fits.add fit
  intoTarget.add(not target.isNil)
  if target.isNil:
    return (photo(), "")
  scaleAndDrawImage(target, photo(), if fit == fitContain: "contain" else: "cover")
  (target, "")

contextDownloadHook = stubDownload

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: false)
  logger.log = proc(payload: JsonNode) = discard payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc start(name: string, renderScale = 0.0): FrameScene =
  urls = @[]
  fits = @[]
  intoTarget = @[]
  let inputs = parseInterpretedSceneInputs($repoScenes(GalleryDir / name / "scenes.json"))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "gallery", mode: "embedded", width: 800, height: 480, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, renderScale: renderScale)
  init(inputs[0].id, config, logger(config), %*{})

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc send(scene: FrameScene, event: string, payload = %*{}) =
  runEvent(scene, ExecutionContext(scene: scene, event: event, payload: payload, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0))

proc isRed(c: ColorRGBX): bool = c.r > 200 and c.g < 60 and c.b < 60
proc isGreen(c: ColorRGBX): bool = c.g > 170 and c.r < 60 and c.b < 60
proc isBlue(c: ColorRGBX): bool = c.b > 200 and c.r < 60 and c.g < 60

proc checkCovers(image: Image) =
  # 400x400 over 800x480 is 800x800 with 160 rows off the top and the bottom:
  # 40 rows of red, 400 of green, 40 of blue. Stretched it would be 120 of
  # red, contained 480x480 in the middle.
  check image.width == 800 and image.height == 480
  check image[400, 16].isRed()
  check image[400, 80].isGreen()
  check image[20, 240].isGreen()
  check image[780, 240].isGreen()
  check image[400, 400].isGreen()
  check image[400, 464].isBlue()

proc asked(category: string, width = 800, height = 480): string =
  "https://gallery.frameos.net/image?category=" & category & "&width=" & $width & "&height=" & $height &
    "&fit=cover&format=jpg"

suite "the gallery scenes are one app each":
  test "every gallery scene is its gallery's app, and there are six":
    var names: seq[string]
    for kind, dir in walkDir(GalleryDir):
      if kind == pcDir: names.add dir.splitPath().tail
    names.sort()
    var expected: seq[string]
    for (name, _) in Categories: expected.add name
    check names == expected
    for name in names:
      let scene = repoScenes(GalleryDir / name / "scenes.json")[0]
      check scene["app"].getStr() == "frameOSGallery"
      check not scene.hasKey("nodes")

  test "a frame that stays awake asks once, covers the canvas, and holds the picture":
    for (name, category) in Categories:
      let scene = start(name)
      checkCovers(scene.draw())
      check urls == @[asked(category)]
      # Kept at its own size, so placed by the app at every render.
      check intoTarget == @[false]
      # A render before the interval is up: the same picture, nothing asked.
      checkCovers(scene.draw())
      check urls.len == 1

  test "a tap, a key that turns a page and a button ask for the next one":
    let scene = start("Cuteness Overload")
    discard scene.draw()
    scene.send("tap")
    checkCovers(scene.draw())
    check urls.len == 2
    scene.send("keyDown", %*{"key": "ArrowRight", "code": "ArrowRight"})
    discard scene.draw()
    check urls.len == 3
    scene.send("button", %*{"action": "press"})
    discard scene.draw()
    check urls.len == 4
    # A key that is the desktop's, and a long press that is the frame's.
    scene.send("keyDown", %*{"key": "Tab", "code": "Tab", "alt": true})
    scene.send("button", %*{"action": "longPress"})
    discard scene.draw()
    check urls.len == 4

  test "an ESP32 decodes every render's picture straight into the canvas, under cover":
    setSimulatedEmbedded(true)
    try:
      let scene = start("Masterpieces")
      checkCovers(scene.draw())
      checkCovers(scene.draw())
      check urls == @[asked("masterpieces"), asked("masterpieces")]
      check intoTarget == @[true, true]
      check fits == @[fitCover, fitCover]
    finally:
      setSimulatedEmbedded(false)

  test "at a render scale the gallery is asked for the panel's pixels":
    let scene = start("Made in Space", renderScale = 2.0)
    checkCovers(scene.draw())
    check urls == @[asked("space-gallery")]
    setSimulatedEmbedded(true)
    try:
      let device = start("Made in Space", renderScale = 2.0)
      checkCovers(device.draw())
      check urls == @[asked("space-gallery")]
      check intoTarget == @[true]
    finally:
      setSimulatedEmbedded(false)
