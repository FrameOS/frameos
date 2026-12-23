## What a JavaScript app needs to show a folder's pictures, as the Local Image
## and Zoom & pan nodes do:
##
## - a folder anywhere on the frame, for an app whose permissions have
##   "files": `listAssets` and `loadAssetImage` take a whole path under
##   `storage: "files"` (not on an ESP32, where every file is in a storage).
##   The call says it, so a plane reads the permission off the code like any
##   other (utils/sceneAccess.ts, docs/scene-access-fixtures.json);
## - a kept picture whole, in its own shape, as small as still covers a size
##   (`whole`);
## - `frameos.placeImage(null, picture, { part, box })`: part of a kept picture
##   resampled into the canvas, by the resampler Zoom & pan drew with.
##
## And what a graph's Local Image node needs written as an app
## (docs/graph-to-app.md, the helpers' `localImage`): a file's size anywhere
## the app lists (the node left out a file with nothing in it), the photo's
## EXIF beside its picture, every placement the node decoded under, and
## `context.repainting`.
##
## Through the interpreter, over folders of one-color pictures the test
## writes: which picture shows is the color in the middle of the canvas.

import std/[json, os, sets, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../utils/resample
import ../js_runtime/app_runtime
import ./repo_scenes

const Samples = "../repo/scenes/samples/"

let
  base = getTempDir() / "frameos-test-local-photo-scenes"
  assetsDir = base / "assets"
  elsewhere = base / "elsewhere"

var logged: seq[string]

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

const Colors = {"red": (230, 20, 20), "green": (20, 200, 20), "blue": (20, 20, 230), "yellow": (230, 230, 20),
  "white": (240, 240, 240)}.toTable

proc picture(path, color: string, width = 60, height = 40) =
  createDir(path.parentDir)
  let image = newImage(width, height)
  let (r, g, b) = Colors[color]
  image.fill(rgba(r.uint8, g.uint8, b.uint8, 255))
  writeFile(path, image.encodeImage(PngFormat))

proc quarters(path: string) =
  ## 80x40: red and green over blue and yellow, a quarter each.
  createDir(path.parentDir)
  let image = newImage(80, 40)
  for y in 0 ..< 40:
    for x in 0 ..< 80:
      let name = if y < 20: (if x < 40: "red" else: "green") else: (if x < 40: "blue" else: "yellow")
      let (r, g, b) = Colors[name]
      image[x, y] = rgba(r.uint8, g.uint8, b.uint8, 255)
  writeFile(path, image.encodeImage(PngFormat))

proc colorOf(c: ColorRGBX): string =
  ## The name of the picture a pixel is of; "black" for the scene's background.
  result = "black"
  for name, (r, g, b) in Colors.pairs:
    if abs(c.r.int - r) < 30 and abs(c.g.int - g) < 30 and abs(c.b.int - b) < 30:
      return name

proc folders() =
  ## assets/trip: a.png (red), B.png (green), day2/c.png (blue), and what is
  ## no picture. elsewhere: y.png (yellow), z.png (white).
  removeDir(base)
  picture(assetsDir / "trip" / "a.png", "red")
  picture(assetsDir / "trip" / "B.png", "green")
  picture(assetsDir / "trip" / "day2" / "c.png", "blue")
  writeFile(assetsDir / "trip" / "notes.txt", "no picture")
  picture(elsewhere / "y.png", "yellow")
  picture(elsewhere / "z.png", "white")

proc start(scenes: string, state: JsonNode, width = 200, height = 100, sandbox = "", renderScale = 0.0): FrameScene =
  logged = @[]
  let inputs = parseInterpretedSceneInputs(scenes, SceneFiles(kind: sfResident))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "photos", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, assetsPath: assetsDir,
    renderScale: renderScale)
  if sandbox.len > 0:
    config.js = JsRuntimeConfig(assetSandbox: sandbox)
  init(inputs[0].id, config, logger(config), state)

proc draw(scene: FrameScene): tuple[image: Image, sleep: float] =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  let image = render(scene, context).copy()
  (image, context.nextSleep)

proc errors(): seq[string] =
  for line in logged:
    if "error" in line.toLowerAscii():
      result.add line

# --- What an app can ask of the runtime -------------------------------------

const ProbeApp = """
export function get(app, context) {
  const s = app.state
  const where = s.storage ? { storage: s.storage } : {}
  if (s.ask === 'bytes') frameos.setState('answer', frameos.assetSize(s.path, where))
  if (s.ask === 'repainting') frameos.setState('answer', [context.repainting, Object.keys(context).includes('repainting')])
  if (s.ask === 'exif' || s.ask === 'fit') {
    const loaded = frameos.loadAssetImage(s.path, s.ask === 'exif' ? { exif: true, ...where } : { fit: s.fit, ...where })
    frameos.setState('answer', loaded ? { exif: loaded.exif ?? null, exifSummary: loaded.exifSummary ?? null } : null)
    return loaded || <div className="w-full h-full bg-black" />
  }
  if (s.ask === 'list') frameos.setState('answer', frameos.listAssets(s.path, { shallow: s.shallow === true, ...where }))
  if (s.ask === 'read') frameos.setState('answer', frameos.readAsset(s.path, { text: true, ...where }))
  if (s.ask === 'exists') frameos.setState('answer', frameos.assetExists(s.path, where))
  if (s.ask === 'size') {
    const kept = frameos.loadAssetImage(s.path, { keep: true, whole: s.whole === true, width: 400, height: 200 })
    frameos.setState('answer', kept ? [kept.width, kept.height] : null)
    return <div className="w-full h-full" />
  }
  if (s.ask === 'place') {
    const kept = frameos.loadAssetImage(s.path, { keep: true })
    const options = {}
    if (s.part) options.part = s.part
    if (s.box) options.box = s.box
    const canvas = frameos.placeImage(null, kept, options)
    frameos.setState('answer', canvas ? [canvas.width, canvas.height] : null)
    // The canvas is one whoever is asked for it.
    if (s.mark) frameos.draw(canvas, '<rect x="0" y="0" width="10" height="10" fill="#ffffff" />')
    return canvas || <div className="w-full h-full" />
  }
  if (s.ask === 'placeNothing') {
    frameos.setState('answer', [frameos.placeImage(null, null), frameos.placeImage(null, { __frameosType: 'imageRef', id: 9999 })])
    return <div className="w-full h-full" />
  }
  const loaded = s.ask === 'load' ? frameos.loadAssetImage(s.path, { fit: 'cover', ...where }) : null
  if (s.ask === 'load') frameos.setState('answer', loaded !== null)
  return loaded || <div className="w-full h-full bg-black" />
}
"""

proc probe(permissions: seq[string]): string =
  $(%*[{"id": "tests/photos/probe", "name": "probe", "app": "probe",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "ask", "type": "string", "value": ""}, {"name": "path", "type": "string", "value": ""},
      {"name": "answer", "type": "json", "value": ""}],
    "apps": {"probe": {"sources": {"app.tsx": ProbeApp,
      "config.json": $(%*{"name": "Probe", "category": "data", "permissions": permissions,
        "output": [{"name": "image", "type": "image"}]})}}}}])

proc ask(permissions: seq[string], state: JsonNode, sandbox = "", renderScale = 0.0): tuple[answer: JsonNode, image: Image] =
  let scene = start(probe(permissions), state, sandbox = sandbox, renderScale = renderScale)
  let image = scene.draw().image
  (scene.state{"answer"}, image)

suite "a folder anywhere on the frame, for an app with \"files\"":
  setup:
    folders()
  teardown:
    removeDir(base)

  test "listed whole under the storage \"files\", its paths the ones loadAssetImage takes there":
    check ask(@["files"], %*{"ask": "list", "path": elsewhere, "storage": "files"}).answer ==
      %*[elsewhere / "y.png", elsewhere / "z.png"]
    check ask(@["files", "assets"], %*{"ask": "list", "path": elsewhere & "/", "shallow": true, "storage": "files"}).answer ==
      %*[elsewhere / "y.png", elsewhere / "z.png"]
    let (answer, loaded) = ask(@["files"], %*{"ask": "load", "path": elsewhere / "z.png", "storage": "files"})
    check answer == %true
    check colorOf(loaded[100, 50]) == "white"
    check errors().len == 0

  test "the assets folder is read as before, by paths from it":
    check ask(@["files"], %*{"ask": "list", "path": "trip"}).answer ==
      %*["trip/B.png", "trip/a.png", "trip/day2/c.png", "trip/notes.txt"]
    check colorOf(ask(@["files"], %*{"ask": "load", "path": "trip/B.png"}).image[100, 50]) == "green"
    # A whole path into the assets folder is a path anywhere: listed whole.
    check ask(@["files"], %*{"ask": "list", "path": assetsDir / "trip" / "day2", "storage": "files"}).answer ==
      %*[assetsDir / "trip" / "day2" / "c.png"]

  test "a whole path that names no such storage is the assets folder's, and refused":
    check ask(@["files"], %*{"ask": "list", "path": elsewhere}).answer == %*[]
    check ask(@["files"], %*{"ask": "load", "path": elsewhere / "z.png"}).answer == %false
    check ask(@["files"], %*{"ask": "load", "path": elsewhere / "z.png", "storage": "assets"}).answer == %false

  test "and the storage takes whole paths alone":
    check ask(@["files"], %*{"ask": "list", "path": "trip", "storage": "files"}).answer == %*[]
    check ask(@["files"], %*{"ask": "list", "path": "", "storage": "files"}).answer == %*[]
    check ask(@["files"], %*{"ask": "load", "path": "trip/B.png", "storage": "files"}).answer == %false

  test "no other app reads there":
    for permissions in [@["assets"], @["assets", "assets-write"], newSeq[string]()]:
      check ask(permissions, %*{"ask": "list", "path": elsewhere, "storage": "files"}).answer == %*[]
      let (answer, image) = ask(permissions, %*{"ask": "load", "path": elsewhere / "z.png", "storage": "files"})
      check answer == %false
      check colorOf(image[100, 50]) == "black"

  test "and no other call does, with \"files\" or without":
    writeFile(elsewhere / "secret.txt", "a key")
    check ask(@["files"], %*{"ask": "read", "path": elsewhere / "secret.txt", "storage": "files"}).answer.kind == JNull
    check ask(@["files"], %*{"ask": "exists", "path": elsewhere / "secret.txt", "storage": "files"}).answer == %false
    check ask(@["files"], %*{"ask": "read", "path": elsewhere / "secret.txt"}).answer.kind == JNull
    # In the assets folder it reads, as "assets" does.
    check ask(@["files"], %*{"ask": "read", "path": "trip/notes.txt"}).answer == %"no picture"

  test "a path that climbs is no path":
    check ask(@["files"], %*{"ask": "list", "path": elsewhere & "/../elsewhere", "storage": "files"}).answer == %*[]
    check ask(@["files"], %*{"ask": "load", "path": elsewhere & "/../elsewhere/z.png", "storage": "files"}).answer == %false
    check ask(@["files"], %*{"ask": "list", "path": "/", "storage": "files"}).answer == %*[]

  test "a frame that holds every app to its scene's folder holds this one":
    check ask(@["files"], %*{"ask": "list", "path": elsewhere, "storage": "files"}, sandbox = "scene").answer == %*[]
    check ask(@["files"], %*{"ask": "load", "path": elsewhere / "z.png", "storage": "files"}, sandbox = "scene").answer == %false

  test "the grant is read from the app's config":
    check filesGrantFromConfig(%*{"permissions": ["assets", "files"]})
    check not filesGrantFromConfig(%*{"permissions": ["assets"]})
    check not filesGrantFromConfig(%*{"permissions": "files"})
    check not filesGrantFromConfig(%*{})

proc withExif(jpeg: string): string =
  ## The JPEG with a camera's name in an EXIF segment after its start: IFD0
  ## with Make (its text after the directory) and Model (in the entry).
  proc u16(v: int): string = result.add chr(v and 0xff); result.add chr((v shr 8) and 0xff)
  proc u32(v: int): string = u16(v and 0xffff) & u16((v shr 16) and 0xffff)
  let make = "Canon\0"
  let tiff = "II" & u16(42) & u32(8) & u16(2) &
    u16(0x010F) & u16(2) & u32(make.len) & u32(8 + 2 + 2 * 12 + 4) &
    u16(0x0110) & u16(2) & u32(4) & "EOS\0" & u32(0) & make
  let payload = "Exif\0\0" & tiff
  jpeg[0 .. 1] & "\xFF\xE1" & chr((payload.len + 2) shr 8) & chr((payload.len + 2) and 0xff) & payload & jpeg[2 .. ^1]

suite "what Local Image knew of a file, for an app":
  setup:
    folders()
  teardown:
    removeDir(base)

  test "a file's size, in the assets folder and anywhere an app with \"files\" lists":
    writeFile(assetsDir / "trip" / "empty.png", "")
    writeFile(elsewhere / "empty.png", "")
    check ask(@["files"], %*{"ask": "bytes", "path": "trip/notes.txt"}).answer == %10
    check ask(@["files"], %*{"ask": "bytes", "path": "trip/empty.png"}).answer == %0
    check ask(@["files"], %*{"ask": "bytes", "path": elsewhere / "empty.png", "storage": "files"}).answer == %0
    check ask(@["files"], %*{"ask": "bytes", "path": elsewhere / "y.png", "storage": "files"}).answer.getInt() > 0
    check ask(@["files"], %*{"ask": "bytes", "path": elsewhere / "none.png", "storage": "files"}).answer == %(-1)

  test "and nowhere else: no grant, no storage said, a path that climbs, a frame that holds apps to their scene":
    let there = elsewhere / "y.png"
    check ask(@["assets"], %*{"ask": "bytes", "path": there, "storage": "files"}).answer == %(-1)
    check ask(@["files"], %*{"ask": "bytes", "path": there}).answer == %(-1)
    check ask(@["files"], %*{"ask": "bytes", "path": elsewhere & "/../elsewhere/y.png", "storage": "files"}).answer == %(-1)
    check ask(@["files"], %*{"ask": "bytes", "path": there, "storage": "files"}, sandbox = "scene").answer == %(-1)
    check ask(@["files"], %*{"ask": "bytes", "path": "trip/notes.txt", "storage": "files"}).answer == %(-1)

  test "a photo's EXIF beside its picture when it is asked for, and not otherwise":
    let jpeg = withExif(readFile(Samples & "Sand/image.jpg"))
    writeFile(assetsDir / "trip" / "camera.jpg", jpeg)
    writeFile(elsewhere / "camera.jpg", jpeg)
    for state in [%*{"ask": "exif", "path": "trip/camera.jpg"},
        %*{"ask": "exif", "path": elsewhere / "camera.jpg", "storage": "files"}]:
      let (answer, image) = ask(@["files"], state)
      check answer["exif"]["make"].getStr() == "Canon"
      check answer["exif"]["model"].getStr() == "EOS"
      check "Canon EOS" in answer["exifSummary"].getStr()
      # The picture is the photo, drawn over the scene's black.
      check image[100, 50] != rgbx(0, 0, 0, 255)
    check ask(@["files"], %*{"ask": "fit", "fit": "cover", "path": "trip/camera.jpg"}).answer == %*{"exif": nil, "exifSummary": nil}
    # A picture with none: no keys, and the picture all the same.
    let (plain, image) = ask(@["files"], %*{"ask": "exif", "path": "trip/a.png"})
    check plain{"exif", "make"}.isNil
    check colorOf(image[100, 50]) == "red"
    check errors().len == 0

  test "a fit at an edge or a corner places the picture as it is, as Local Image decoded it for its image node":
    # 60x40 in 200x100: which corners of the canvas hold the picture.
    for (fit, at) in [("top-left", (10, 10)), ("top-right", (190, 10)), ("bottom-left", (10, 90)),
        ("bottom-right", (190, 90)), ("top-center", (100, 10)), ("bottom-center", (100, 90)),
        ("center-left", (10, 50)), ("center-right", (190, 50)), ("center", (100, 50))]:
      let image = ask(@["assets"], %*{"ask": "fit", "fit": fit, "path": "trip/a.png"}).image
      checkpoint fit
      var red = 0
      for y in 0 ..< 100:
        for x in 0 ..< 200:
          if colorOf(image[x, y]) == "red": inc red
      check red == 60 * 40
      check colorOf(image[at[0], at[1]]) == "red"
    check errors().len == 0

  test "context.repainting says the scene is drawn again before it is due":
    let scene = start(probe(@[]), %*{"ask": "repainting"})
    discard scene.draw()
    check scene.state["answer"] == %*[false, true]
    scene.repainting = true
    discard scene.draw()
    check scene.state["answer"] == %*[true, true]

suite "a kept picture whole":
  test "in its own shape, as small as still covers the size; without it, the size":
    removeDir(base)
    createDir(assetsDir)
    # 800x600, a JPEG: scaled as it decodes. Asked for 400x200.
    copyFile(Samples & "Sand/image.jpg", assetsDir / "sand.jpg")
    try:
      let whole = ask(@["assets"], %*{"ask": "size", "path": "sand.jpg", "whole": true}).answer
      check whole[0].getInt() == 400
      check whole[1].getInt() in 299 .. 301
      check ask(@["assets"], %*{"ask": "size", "path": "sand.jpg"}).answer == %*[400, 200]
    finally:
      removeDir(base)

suite "frameos.placeImage: part of a kept picture in the canvas":
  setup:
    removeDir(base)
    quarters(assetsDir / "four.png")
  teardown:
    removeDir(base)

  test "the whole picture over the whole canvas, and the canvas comes back":
    let (answer, image) = ask(@["assets"], %*{"ask": "place", "path": "four.png"})
    check answer == %*[200, 100]
    check colorOf(image[50, 25]) == "red"
    check colorOf(image[150, 25]) == "green"
    check colorOf(image[50, 75]) == "blue"
    check colorOf(image[150, 75]) == "yellow"
    check errors().len == 0

  test "a part of it fills the canvas":
    # The right half: green over yellow.
    let image = ask(@["assets"], %*{"ask": "place", "path": "four.png", "part": [40, 0, 40, 40]}).image
    check colorOf(image[10, 25]) == "green"
    check colorOf(image[190, 25]) == "green"
    check colorOf(image[10, 75]) == "yellow"
    check colorOf(image[190, 75]) == "yellow"
    # One quarter.
    let blue = ask(@["assets"], %*{"ask": "place", "path": "four.png", "part": [0, 20, 40, 20]}).image
    for (x, y) in [(5, 5), (195, 5), (5, 95), (195, 95), (100, 50)]:
      check colorOf(blue[x, y]) == "blue"

  test "in a box of the canvas, the rest the scene's background, at any render scale":
    for scale in [0.0, 2.0]:
      # The app's pixels: half of them the panel's at a scale of 2.
      let k = if scale == 2.0: 0.5 else: 1.0
      let image = ask(@["assets"], %*{"ask": "place", "path": "four.png", "part": [0, 0, 40, 20],
        "box": [100.0 * k, 20.0 * k, 80.0 * k, 60.0 * k]}, renderScale = scale).image
      check colorOf(image[102, 22]) == "red"
      check colorOf(image[178, 78]) == "red"
      check colorOf(image[98, 50]) == "black"
      check colorOf(image[182, 50]) == "black"
      check colorOf(image[140, 18]) == "black"
      check colorOf(image[140, 82]) == "black"
      check colorOf(image[20, 50]) == "black"

  test "what comes back is the canvas: the app draws on it and returns it":
    let image = ask(@["assets"], %*{"ask": "place", "path": "four.png", "mark": true}).image
    check colorOf(image[5, 5]) == "white"
    check colorOf(image[50, 25]) == "red"

  test "it is the resampler's draw, once":
    let before = testDrawsFrom
    discard ask(@["assets"], %*{"ask": "place", "path": "four.png", "part": [10, 10, 20, 20]})
    var draws = 0
    for format in PixelFormat:
      draws += testDrawsFrom[format] - before[format]
    check draws == 1

  test "numbers that are none do no harm":
    for part in [%*[0, 0, 0, 0], %*[0, 0, -5, 20], %*["a", nil, 20, 20], %*[1e30, -1e30, 20, 20], %*[10, 10]]:
      let image = ask(@["assets"], %*{"ask": "place", "path": "four.png", "part": part}).image
      check image.width == 200
    check errors().len == 0
    # A part cut short takes nothing of the box's: the whole picture, in the box.
    let image = ask(@["assets"], %*{"ask": "place", "path": "four.png", "part": [10, 10], "box": [100, 0, 100, 100]}).image
    check colorOf(image[50, 50]) == "black"
    check colorOf(image[125, 25]) == "red"
    check colorOf(image[175, 75]) == "yellow"

  test "no picture, no canvas":
    check ask(@["assets"], %*{"ask": "placeNothing"}).answer == %*[nil, nil]

suite "the SD card image sample's keys":
  setup:
    removeDir(base)
    for i in 0 ..< 6: picture(assetsDir / "photo" & $i & ".png", "red")
  teardown:
    removeDir(base)

  proc sample(order: string, more = newJObject()): FrameScene =
    var state = %*{"imageFolder": assetsDir, "imageOrder": order}
    for key, value in more: state[key] = value
    start($repoScenes(Samples & "SD card image/scenes.json"), state)

  proc press(scene: FrameScene, role: string, label = "") =
    var context = ExecutionContext(scene: scene, event: "button", hasImage: false, loopKey: ".",
      payload: %*{"pin": 1, "label": label, "role": role, "action": "press"})
    runEvent(scene, context)

  proc send(scene: FrameScene, event: string) =
    var context = ExecutionContext(scene: scene, event: event, payload: %*{}, hasImage: false, loopKey: ".")
    runEvent(scene, context)

  proc shown(scene: FrameScene): string =
    discard scene.draw()
    scene.state{"localImageMetadata", "filename"}.getStr()

  test "by name: next, previous, Action and Refresh, and the timer's next":
    let scene = sample("alphabetical")
    check scene.shown() == "photo0.png"
    scene.press("next")
    check scene.shown() == "photo1.png"
    scene.press("primary", "AI")
    check scene.shown() == "photo2.png"
    scene.press("prev")
    check scene.shown() == "photo1.png"
    scene.press("primary", "REFRESH")
    check scene.shown() == "photo1.png"
    check scene.shown() == "photo2.png"
    scene.send("back")
    check scene.shown() == "photo1.png"
    scene.send("forward")
    check scene.shown() == "photo2.png"
    # Presses one render answers add up, and wrap round the folder.
    for _ in 0 ..< 3: scene.press("prev")
    check scene.shown() == "photo5.png"
    scene.press("next")
    scene.press("prev")
    check scene.shown() == "photo5.png"
    check errors().len == 0

  test "at random: back over the pictures shown, the round before's last too":
    let scene = sample("random")
    var seen: seq[string]
    for _ in 0 ..< 8: seen.add scene.shown()
    check seen[0 .. 5].toHashSet().len == 6
    for i in countdown(6, 3):
      scene.press("prev")
      check scene.shown() == seen[i]
    scene.press("primary", "REFRESH")
    check scene.shown() == seen[3]
    scene.press("next")
    check scene.shown() == seen[4]
    for _ in 0 ..< 3: scene.press("prev")
    check scene.shown() == seen[1]
    # Before the first picture there is none: it stays.
    for _ in 0 ..< 3: scene.press("prev")
    check scene.shown() == seen[0]
    check errors().len == 0

  test "a frame that slept knows the picture it showed from its state alone":
    for order in ["alphabetical", "random"]:
      let before = sample(order)
      var seen: seq[string]
      for _ in 0 ..< 3: seen.add before.shown()
      let counter = %*{"counter": before.state["counter"]}
      for (role, label, want) in [("prev", "", seen[1]), ("primary", "REFRESH", seen[2])]:
        let woken = sample(order, counter)
        woken.press(role, label)
        check woken.shown() == want

  test "a file with nothing in it is passed over both ways":
    writeFile(assetsDir / "photo1.png", "")
    let scene = sample("alphabetical")
    check scene.shown() == "photo0.png"
    scene.press("next")
    check scene.shown() == "photo2.png"
    scene.press("prev")
    check scene.shown() == "photo0.png"
