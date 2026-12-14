## The two samples that showed a folder's pictures through the Local Image
## node are one app each: SD card image (one picture a render, by name or at
## random) and Slideshow with motion (one picture a cycle, under a slow zoom
## and pan). And what a JavaScript app needed for them that Local Image and
## Zoom & pan had:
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
## And what an app needs to do all a graph's Local Image node did: a file's
## size anywhere the app lists (the node left out a file with nothing in it),
## the photo's EXIF beside its picture, every placement the node decoded
## under, and `context.repainting`.
##
## Through the interpreter, over folders of one-color pictures the test
## writes: which picture shows is the color in the middle of the canvas.

import std/[algorithm, json, os, sets, strutils, tables, unittest]
import pixie
import ../interpreter
import ../planner
import ../scene_app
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

proc shown(scene: FrameScene): string =
  ## The picture a render shows: the color in the canvas's middle.
  let image = scene.draw().image
  colorOf(image[image.width div 2, image.height div 2])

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
  ## With the planner off, the graph the scene stands for: a scene that is one
  ## app is offered its canvas whatever the planner says (runSceneApp).
  let scenes = %*[{"id": "tests/photos/probe", "name": "probe", "app": "probe",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "ask", "type": "string", "value": ""}, {"name": "path", "type": "string", "value": ""},
      {"name": "answer", "type": "json", "value": ""}],
    "apps": {"probe": {"sources": {"app.tsx": ProbeApp,
      "config.json": $(%*{"name": "Probe", "category": "data", "permissions": permissions,
        "output": [{"name": "image", "type": "image"}]})}}}}]
  if not imageFusionEnabled:
    scenes[0]["nodes"] = sceneAppNodes("probe")
    scenes[0]["edges"] = sceneAppEdges()
    scenes[0].delete("app")
  $scenes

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

  test "with no canvas offered (the planner off) a host draws the same, into a picture of the canvas's size":
    for state in [%*{"ask": "place", "path": "four.png", "part": [40, 0, 40, 40]},
        %*{"ask": "place", "path": "four.png", "part": [0, 0, 40, 20], "box": [100, 20, 80, 60], "mark": true}]:
      let offered = ask(@["assets"], state).image
      imageFusionEnabled = false
      try:
        let (answer, unoffered) = ask(@["assets"], state)
        check answer == %*[200, 100]
        check errors().len == 0
        var apart = 0
        for y in 0 ..< 100:
          for x in 0 ..< 200:
            if offered[x, y] != unoffered[x, y]:
              inc apart
        check apart == 0
      finally:
        imageFusionEnabled = true

  test "no picture, no canvas":
    check ask(@["assets"], %*{"ask": "placeNothing"}).answer == %*[nil, nil]

# --- SD card image ----------------------------------------------------------

proc sdCard(state: JsonNode, width = 200, height = 100): FrameScene =
  start($repoScenes(Samples & "SD card image/scenes.json"), state, width, height)

suite "SD card image is one app":
  setup:
    folders()
  teardown:
    removeDir(base)

  test "the sample is one app with Local Image's permission, and hears the frame's keys":
    let scenes = repoScenes(Samples & "SD card image/scenes.json")
    check scenes[0]["app"].getStr() == "sdCardImage"
    check not scenes[0].hasKey("nodes")
    let config = parseJson(scenes[0]["apps"]["sdCardImage"]["sources"]["config.json"].getStr())
    # As a save writes it: the storage "files" its code names, and the asset calls.
    check config["permissions"] == %*["files", "assets"]
    check config["events"] == %*["button"]
    let scene = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical"})
    check sceneListensTo(scene, "button")

  test "by name whatever its case, a picture a render, the place kept in the counter":
    let scene = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical"})
    check scene.shown() == "red"     # a.png
    check scene.state{"counter"}.getInt() == 1
    check scene.shown() == "green"   # B.png
    check scene.shown() == "blue"    # day2/c.png
    check scene.state{"counter"}.getInt() == 0
    check scene.shown() == "red"
    check errors().len == 0

  test "it goes on where the counter says, after a restart":
    check sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical", "counter": 2}).shown() == "blue"
    # A counter past the folder's end is one within it.
    check sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical", "counter": 7}).shown() == "green"

  test "a picture that came or went moves the place with it":
    let scene = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical"})
    check scene.shown() == "red"
    # One before the picture shown: the next is still the one after it.
    picture(assetsDir / "trip" / "0.png", "yellow")
    check scene.shown() == "green"
    removeFile(assetsDir / "trip" / "a.png")
    check scene.shown() == "blue"
    # The one shown last gone too: the counter says where, as after a restart.
    removeFile(assetsDir / "trip" / "day2" / "c.png")
    check scene.state{"counter"}.getInt() == 0
    check scene.shown() == "yellow"

  test "at random: every picture once before any comes again, round after round":
    picture(assetsDir / "trip" / "d.png", "yellow")
    picture(assetsDir / "trip" / "e.png", "white")
    let scene = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "random"})
    for round in 1 .. 3:
      var seen = initHashSet[string]()
      for i in 1 .. 5:
        seen.incl scene.shown()
      check seen.len == 5
    check errors().len == 0

  test "at random: a frame that starts anew goes on in its round, and no round opens with the picture just shown":
    picture(assetsDir / "trip" / "d.png", "yellow")
    var counter = %0
    var before = ""
    for round in 1 .. 8:
      var seen = initHashSet[string]()
      for i in 1 .. 4:
        let scene = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "random", "counter": counter})
        let shown = scene.shown()
        check shown != before
        before = shown
        seen.incl shown
        # The seed and the key: more than an ESP32's int holds.
        counter = scene.state{"counter"}
        check counter.getBiggestInt() > int64(high(int32))
      check seen.len == 4

  test "at random: the place Local Image kept is this app's too":
    # Round 5's keys of the three names, as data/localImage makes them
    # (apps/data/localImage/app.nim, shuffleKey): the same order, so a frame
    # in the middle of a round stays in it when the scene becomes an app.
    var expected = @[("a.png", "red"), ("B.png", "green"), ("day2/c.png", "blue")]
    proc mixBits(value: uint32): uint32 =
      result = value
      result = (result xor (result shr 16)) * 0x85ebca6b'u32
      result = (result xor (result shr 13)) * 0xc2b2ae35'u32
      result = result xor (result shr 16)
    proc key(name: string): uint32 =
      result = mixBits(5)
      for c in name: result = (result xor uint32(ord(c))) * 16777619'u32
      result = max(mixBits(result), 1'u32)
    expected.sort(proc(a, b: (string, string)): int = cmp(key(a[0]), key(b[0])))
    let scene = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "random", "counter": 5'i64 shl 32})
    for (name, color) in expected:
      check scene.shown() == color
      check scene.state{"counter"}.getBiggestInt() == ((5'i64 shl 32) or int64(key(name)))

  test "from random to by name: a place in a round is no counter":
    check sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical",
      "counter": (5'i64 shl 32) or 1}).shown() == "red"

  test "the whole assets folder when none is given, and the search in a name":
    check sdCard(%*{"imageFolder": "", "imageOrder": "alphabetical"}).shown() == "red"
    check sdCard(%*{"imageFolder": assetsDir, "imageOrder": "alphabetical", "counter": 2}).shown() == "blue"
    let scene = sdCard(%*{"imageFolder": assetsDir, "imageOrder": "alphabetical", "search": "DAY2"})
    check scene.shown() == "blue"
    check scene.shown() == "blue"

  test "one picture for a folder":
    let scene = sdCard(%*{"imageFolder": assetsDir / "trip" / "B.png"})
    check scene.shown() == "green"
    check scene.shown() == "green"

  test "a folder outside the assets folder":
    let scene = sdCard(%*{"imageFolder": elsewhere & "/", "imageOrder": "alphabetical"})
    check scene.shown() == "yellow"
    check scene.shown() == "white"
    check errors().len == 0

  test "the scaling mode places the picture over the scene's background":
    # 60x40 in 200x100: contained it is 150 wide, its own size in the middle under center.
    let contained = sdCard(%*{"imageFolder": assetsDir / "trip" / "a.png", "scalingMode": "contain"}).draw().image
    check colorOf(contained[100, 50]) == "red"
    check colorOf(contained[30, 50]) == "red"
    check colorOf(contained[20, 50]) == "black"
    let centered = sdCard(%*{"imageFolder": assetsDir / "trip" / "a.png", "scalingMode": "center"}).draw().image
    check colorOf(centered[100, 50]) == "red"
    check colorOf(centered[60, 50]) == "black"
    check colorOf(centered[100, 20]) == "black"
    let covered = sdCard(%*{"imageFolder": assetsDir / "trip" / "a.png"}).draw().image
    check colorOf(covered[2, 2]) == "red"
    check colorOf(covered[197, 97]) == "red"

  test "the name at the bottom left, white with a black line around it":
    let plain = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical"}, 400, 240).draw().image
    let named = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical", "showFilename": true},
      400, 240).draw().image
    var white, black, elsewhereChanged = 0
    var box = (400, 240, 0, 0)
    for y in 0 ..< 240:
      for x in 0 ..< 400:
        if named[x, y] != plain[x, y]:
          box = (min(box[0], x), min(box[1], y), max(box[2], x), max(box[3], y))
          if x < 8 or x > 120 or y < 190 or y > 232:
            inc elsewhereChanged
          elif named[x, y].r > 200 and named[x, y].g > 200:
            inc white
          elif named[x, y].r < 60:
            inc black
    check white > 60
    check black > 100
    checkpoint "the name's box: " & $box
    check elsewhereChanged == 0

  test "nothing to show says so":
    let empty = sdCard(%*{"imageFolder": assetsDir / "nothing"})
    discard empty.draw()
    check errors().len > 0
    check ("No images found in the folder: " & assetsDir / "nothing") in errors().join("\n")
    let none = sdCard(%*{"imageFolder": assetsDir, "search": "zebra"})
    discard none.draw()
    check ("No images matching the search query \\\"zebra\\\" found in the folder: " & assetsDir) in errors().join("\n")

  test "a picture that cannot be read is said, and the next render shows the next":
    writeFile(assetsDir / "trip" / "a.png", "not a picture")
    let scene = sdCard(%*{"imageFolder": assetsDir / "trip", "imageOrder": "alphabetical"})
    discard scene.draw()
    check ("An error occurred while loading the image: " & assetsDir / "trip" / "a.png") in errors().join("\n")
    check scene.shown() == "green"

# --- Slideshow with motion --------------------------------------------------

proc slideshow(state: JsonNode, width = 200, height = 100): FrameScene =
  start($repoScenes(Samples & "Ken Burns slideshow/scenes.json"), state, width, height)

proc cycle(scene: FrameScene, seconds: float) =
  ## Another length of cycle is another cycle: the app counts them from the
  ## clock, and a test does not wait one out.
  scene.state["cycleSeconds"] = %seconds

proc loads(): int =
  for line in logged:
    if "Loading image: " in line:
      inc result

suite "Slideshow with motion is one app":
  setup:
    folders()
  teardown:
    removeDir(base)

  test "the sample is one app with Local Image's permission":
    let scenes = repoScenes(Samples & "Ken Burns slideshow/scenes.json")
    check scenes[0]["app"].getStr() == "slideshow"
    check not scenes[0].hasKey("nodes")
    check parseJson(scenes[0]["apps"]["slideshow"]["sources"]["config.json"].getStr())["permissions"] ==
      %*["files", "assets"]

  test "one picture a cycle, by name, read once and resampled every frame":
    let scene = slideshow(%*{"imageFolder": assetsDir / "trip", "cycleSeconds": 1e7})
    let before = testDrawsFrom
    check scene.shown() == "red"
    check scene.shown() == "red"
    check scene.shown() == "red"
    check loads() == 1
    var draws = 0
    for format in PixelFormat:
      draws += testDrawsFrom[format] - before[format]
    check draws == 3
    check scene.state{"counter"}.getInt() == 1
    scene.cycle(2e7)
    check scene.shown() == "green"
    check scene.shown() == "green"
    check loads() == 2
    scene.cycle(3e7)
    check scene.shown() == "blue"
    scene.cycle(4e7)
    check scene.shown() == "red"
    check scene.state{"counter"}.getInt() == 1
    check errors().len == 0

  test "the picture fills the canvas in every motion, and nothing waits":
    for motion in ["kenBurns", "zoomInOut", "zoomIn", "panLeftRight", "panTopBottom", ""]:
      let scene = slideshow(%*{"imageFolder": assetsDir / "trip" / "B.png", "motion": motion, "cycleSeconds": 1e7})
      let (image, sleep) = scene.draw()
      for (x, y) in [(0, 0), (199, 0), (0, 99), (199, 99), (100, 50)]:
        check colorOf(image[x, y]) == "green"
      # The scene's own interval paces it.
      check sleep <= 0

  test "the view is a part of the picture in the canvas's shape, as far in as the cycle is":
    quarters(assetsDir / "four" / "four.png")
    # Back and forth: the middle of the picture's width and height stays in view.
    let scene = slideshow(%*{"imageFolder": assetsDir / "four", "motion": "zoomInOut", "cycleSeconds": 1e7})
    let image = scene.draw().image
    check colorOf(image[20, 10]) == "red"
    check colorOf(image[180, 10]) == "green"
    check colorOf(image[20, 90]) == "blue"
    check colorOf(image[180, 90]) == "yellow"

  test "another folder or search starts at the counter again":
    let scene = slideshow(%*{"imageFolder": assetsDir / "trip", "cycleSeconds": 1e7})
    check scene.shown() == "red"
    scene.state["imageFolder"] = %elsewhere
    scene.state["counter"] = %1
    check scene.shown() == "white"
    scene.state["search"] = %"y"
    scene.state["counter"] = %0
    check scene.shown() == "yellow"

  test "an empty folder says so and looks again in half a minute at most":
    let scene = slideshow(%*{"imageFolder": assetsDir / "nothing", "cycleSeconds": 1e7})
    let (_, sleep) = scene.draw()
    check ("No images found in the folder: " & assetsDir / "nothing") in errors().join("\n")
    check sleep > 0 and sleep <= 30

  test "a picture that cannot be read is read once a cycle, not once a frame":
    writeFile(assetsDir / "trip" / "a.png", "not a picture")
    let scene = slideshow(%*{"imageFolder": assetsDir / "trip", "cycleSeconds": 1e7})
    var sleep = 0.0
    for i in 1 .. 3:
      sleep = scene.draw().sleep
    check loads() == 1
    check sleep > 0 and sleep <= 30
    check ("An error occurred while loading the image: " & assetsDir / "trip" / "a.png") in errors().join("\n")
    scene.cycle(2e7)
    check scene.shown() == "green"
