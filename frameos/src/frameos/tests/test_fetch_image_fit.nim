## `frameos.fetchImage(url, { fit })` for a picture that is not kept: the app
## places it in what it is drawn on, in the consumer's stead. A scene that is
## one app (docs/scene-apps.md) has no image node to say cover or contain; its
## app says it here, and the picture is still decoded straight into the canvas
## where a runtime does that (an ESP32). The download is answered at the test
## seam twice: as a host answers (the photo at its own size, the target left
## alone) and as a device does (decoded into the target under the fit asked).
## Both must draw the same picture. `frameos.loadAssetImage(path, { fit })`
## is the same for a file of the assets. With `box` the picture goes in one
## rectangle of the canvas, and the canvas is what the app gets back.
## With the planner off no canvas is offered: on a host the app's picture is
## placed in one of the canvas's size, and the scene draws the same
## (docs/value-pipeline.md, principle 4). A scene that is one app is offered
## its canvas whatever the planner says (interpreter.runSceneApp), so with
## the planner off it is rendered as the graph it stands for.

import std/[base64, json, os, strutils, tables, unittest]
import pixie
import ../interpreter
import ../planner
import ../scene_app
import ../types
import ../utils/app_images
import ../utils/asset_colors
import ../utils/image
import ../js_runtime/app_runtime

var
  asDevice = false
  fitsAsked: seq[ScaledDecodeFit]
  intoTarget: seq[bool]
  targets: seq[tuple[w, h: int, view: bool]]
  canvas: Image ## What the last render drew on.
  renderErrors: seq[string] ## What the scenes logged as errors, since a test emptied it.

proc photo(): Image =
  ## 100x100: red over green over blue, a third each.
  result = newImage(100, 100)
  for y in 0 ..< 100:
    let color = if y < 33: rgba(230, 20, 20, 255) elif y < 67: rgba(20, 200, 20, 255) else: rgba(20, 20, 230, 255)
    for x in 0 ..< 100:
      result[x, y] = color

proc stubDownload(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  fitsAsked.add fit
  intoTarget.add(not target.isNil)
  if not target.isNil: targets.add (target.width, target.height, target.isView)
  if url == "https://photos.test/missing.jpg":
    return (nil, "")
  if target.isNil or not asDevice:
    return (photo(), "")
  let mode = case fit
    of fitContain: "contain"
    of fitStretch: "stretch"
    else: "cover"
  scaleAndDrawImage(target, photo(), mode)
  (target, "")

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: false)
  logger.log = proc(payload: JsonNode) =
    if payload{"event"}.getStr().contains("error"): renderErrors.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

const PhotoApp = """
export function get(app) {
  const options = app.state.fit ? { fit: app.state.fit } : undefined
  return frameos.fetchImage(app.state.url || 'https://photos.test/one.jpg', options).image
}
"""

const CaptionApp = """
export function get(app) {
  const photo = frameos.fetchImage('https://photos.test/one.jpg', { fit: app.state.fit })
  // In the picture's own pixels: the canvas's, where the decode went into it.
  const drew = frameos.draw(photo.image, '<rect x="150" y="60" width="40" height="30" fill="#ffffff" />')
  if (!drew) throw new Error('frameos.draw refused the picture')
  return photo.image
}
"""

const BandApp = """
export function get(app) {
  const photo = frameos.fetchImage('https://photos.test/one.jpg', { fit: 'cover' })
  // A UI over the picture: a white band along its bottom, a fifth of it.
  frameos.draw(photo.image, <div className="w-full h-full flex flex-col justify-end"><div className="h-[20px] bg-white" /></div>)
  return photo.image
}
"""

const AssetApp = """
export function get(app) {
  return frameos.loadAssetImage('one.png', app.state.fit ? { fit: app.state.fit } : undefined)
}
"""

const BoxApp = """
export function get(app) {
  // The photo in a box on the right, a white page down the left.
  const box = app.state.url === 'half' ? [50, 0, 50, 50] : [60, 5, 30, 40]
  const options = { fit: app.state.fit, box }
  if (app.state.url === 'graded') options.colors = { exposure: 0.3 }
  const photo = app.state.url === 'asset' ? { image: frameos.loadAssetImage('one.png', options) }
    : frameos.fetchImage(app.state.url === 'missing' ? 'https://photos.test/missing.jpg' : 'https://photos.test/one.jpg', options)
  const page = <div className="w-full h-full flex"><div className="w-[50px] h-full bg-white" /></div>
  if (!photo.image) return page
  frameos.draw(photo.image, page)
  return photo.image
}
"""

const TwoBoxesApp = """
export function get(app) {
  const left = frameos.fetchImage('https://photos.test/one.jpg', { fit: 'stretch', box: [0, 0, 50, 100] })
  const right = frameos.fetchImage('https://photos.test/two.jpg', { fit: 'contain', box: [150, 0, 50, 100] })
  // One canvas, whichever it is asked of.
  if (frameos.draw(left.image, '<rect x="90" y="40" width="20" height="20" fill="#ffffff" />') !== true) throw new Error('no draw')
  return right.image
}
"""

const EdgeApp = """
export function get(app) {
  // 100x100 contained in 45x100: 45x45, half a row of the canvas at each end.
  return frameos.fetchImage('https://photos.test/one.jpg', { fit: 'contain', box: [10, 0, 45, 100] }).image
}
"""

let assetsDir = getTempDir() / "frameos-test-fetch-image-fit"

proc appEntry(source = PhotoApp, name = "app.ts"): JsonNode =
  %*{"sources": {name: source,
    "config.json": $(%*{"name": "Photo", "category": "data", "output": [{"name": "image", "type": "image"}]})}}

proc oneApp(): string =
  $(%*[{"id": "tests/fit/one-app", "name": "one app", "app": "photo",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "fit", "type": "string", "value": ""}, {"name": "url", "type": "string", "value": ""}],
    "apps": {"photo": appEntry()}}])

proc oneAppCaption(): string =
  $(%*[{"id": "tests/fit/caption", "name": "a caption", "app": "photo",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "fit", "type": "string", "value": ""}],
    "apps": {"photo": appEntry(CaptionApp)}}])

proc oneAppBand(): string =
  $(%*[{"id": "tests/fit/band", "name": "a band", "app": "photo",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "fit", "type": "string", "value": ""}],
    "apps": {"photo": appEntry(BandApp, "app.tsx")}}])

proc oneAppAsset(): string =
  $(%*[{"id": "tests/fit/asset", "name": "an asset", "app": "photo",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "fit", "type": "string", "value": ""}],
    "apps": {"photo": appEntry(AssetApp)}}])

proc oneAppBox(source = BoxApp, name = "app.tsx"): string =
  $(%*[{"id": "tests/fit/asset", "name": "a box", "app": "photo",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "fit", "type": "string", "value": ""}, {"name": "url", "type": "string", "value": ""}],
    "apps": {"photo": appEntry(source, name)}}])

proc oneAppEdge(): string =
  $(%*[{"id": "tests/fit/edge", "name": "an edge", "app": "photo",
    "settings": {"backgroundColor": "#ffffff"},
    "fields": [{"name": "fit", "type": "string", "value": ""}],
    "apps": {"photo": appEntry(EdgeApp)}}])

proc graph(placement: string): string =
  ## The same app under an image node with a placement of its own.
  $(%*[{"id": "tests/fit/graph", "name": "graph",
    "settings": {"backgroundColor": "#000000"},
    "fields": [{"name": "fit", "type": "string", "value": ""}],
    "apps": {"photo": appEntry()},
    "nodes": [
      {"id": "render", "type": "event", "data": {"keyword": "render"}},
      {"id": "image", "type": "app", "data": {"keyword": "render/image", "config": {"placement": placement}}},
      {"id": "photo", "type": "app", "data": {"keyword": "photo", "config": {}}}],
    "edges": [
      {"id": "e1", "source": "render", "sourceHandle": "next", "target": "image", "targetHandle": "prev"},
      {"id": "e2", "source": "photo", "sourceHandle": "fieldOutput", "target": "image",
        "targetHandle": "fieldInput/image"}]}])

proc asGraph(compactScenes: string): string =
  ## The scenes that are one app written as the graph each stands for
  ## (scene_app.nim), which the planner offers a canvas or not.
  let scenes = parseJson(compactScenes)
  for scene in scenes:
    let app = sceneAppKey(scene)
    if app.len > 0:
      scene["nodes"] = sceneAppNodes(app)
      scene["edges"] = sceneAppEdges()
      scene.delete("app")
  $scenes

proc renderScene(scenes: string, fit: string, device: bool, url = "", renderScale = 0.0): Image =
  asDevice = device
  fitsAsked = @[]
  intoTarget = @[]
  targets = @[]
  let inputs = parseInterpretedSceneInputs(if imageFusionEnabled: scenes else: asGraph(scenes),
    SceneFiles(kind: sfResident))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "fit", mode: "embedded", width: 200, height: 100, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, assetsPath: assetsDir,
    renderScale: renderScale)
  let scene = init(inputs[0].id, config, logger(config), %*{"fit": fit, "url": url})
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  clearGradedImages() # as a host does before each render
  canvas = render(scene, context)
  canvas.copy()

proc isRed(c: ColorRGBX): bool = c.r > 200 and c.g < 60 and c.b < 60
proc isGreen(c: ColorRGBX): bool = c.g > 170 and c.r < 60 and c.b < 60
proc isBlue(c: ColorRGBX): bool = c.b > 200 and c.r < 60 and c.g < 60
proc isBlack(c: ColorRGBX): bool = c.r < 10 and c.g < 10 and c.b < 10

proc checkCover(image: Image) =
  # 200x200, the middle half shown: the photo's rows 25 to 75.
  check image[10, 50].isGreen()
  check image[190, 50].isGreen()
  check image[100, 25].isGreen()
  check image[100, 4].isRed()
  check image[100, 96].isBlue()

proc checkContain(image: Image) =
  # 100x100 in the middle, the scene's black beside it.
  check image[10, 50].isBlack()
  check image[190, 50].isBlack()
  check image[100, 25].isRed()
  check image[100, 50].isGreen()
  check image[100, 75].isBlue()
  check image[60, 50].isGreen()

proc checkStretch(image: Image) =
  # 200x100: every row of the photo, twice as wide.
  check image[10, 50].isGreen()
  check image[190, 50].isGreen()
  check image[100, 25].isRed()
  check image[100, 75].isBlue()

suite "fetchImage's fit for a picture that is not kept":
  setup:
    contextDownloadHook = stubDownload
  teardown:
    contextDownloadHook = nil
    setUploadedInterpretedScenes(initTable[SceneId, ExportedInterpretedScene]())

  test "a scene that is one app places its photo: cover, contain, stretch":
    for device in [false, true]:
      checkpoint(if device: "decoded into the target" else: "decoded at its own size")
      checkCover(renderScene(oneApp(), "cover", device))
      check intoTarget == @[true]
      check fitsAsked == @[fitCover]
      checkContain(renderScene(oneApp(), "contain", device))
      check fitsAsked == @[fitContain]
      checkStretch(renderScene(oneApp(), "stretch", device))
      check fitsAsked == @[fitStretch]

  test "with no fit the consumer places it, as before: a scene that is one app stretches":
    for device in [false, true]:
      checkStretch(renderScene(oneApp(), "", device))
      check fitsAsked == @[fitStretch]

  test "the app's fit stands under an image node with a placement of its own":
    for device in [false, true]:
      checkContain(renderScene(graph("cover"), "contain", device))
      check fitsAsked == @[fitContain]
      checkCover(renderScene(graph("contain"), "cover", device))
      check fitsAsked == @[fitCover]
      # None of its own: the node's.
      checkContain(renderScene(graph("contain"), "", device))
      checkCover(renderScene(graph("cover"), "", device))

  test "a file of the assets is placed the same way":
    # An app with no assets permission reads its scene's own folder.
    let folder = assetsDir / "scenes" / "tests_fit_asset"
    createDir(folder)
    writeFile(folder / "one.png", photo().encodeImage(PngFormat))
    try:
      checkCover(renderScene(oneAppAsset(), "cover", false))
      checkContain(renderScene(oneAppAsset(), "contain", false))
      checkStretch(renderScene(oneAppAsset(), "stretch", false))
      checkStretch(renderScene(oneAppAsset(), "", false))
      check fitsAsked.len == 0
    finally:
      removeDir(assetsDir)

  test "frameos.draw draws over the picture just fetched, where it is":
    for device in [false, true]:
      let image = renderScene(oneAppCaption(), "cover", device)
      check image[170, 75] == rgbx(255, 255, 255, 255)
      check image[100, 50].isGreen()
      check image[100, 96].isBlue()
      let contained = renderScene(oneAppCaption(), "contain", device)
      check contained[170, 75] == rgbx(255, 255, 255, 255)
      check contained[10, 50].isBlack()
      check contained[100, 25].isRed()

  test "a UI drawn over the picture is laid out over the whole of it":
    for device in [false, true]:
      let image = renderScene(oneAppBand(), "cover", device)
      check image[10, 90] == rgbx(255, 255, 255, 255)
      check image[190, 90] == rgbx(255, 255, 255, 255)
      check image[100, 82] == rgbx(255, 255, 255, 255)
      check image[100, 70].isBlue() or image[100, 70].isGreen()
      check image[100, 50].isGreen()
      # At a render scale of 2 the UI's pixels are two of the picture's: the
      # band is 40 rows of it, still over its whole width.
      let scaled = renderScene(oneAppBand(), "cover", device, renderScale = 2.0)
      check scaled[10, 64] == rgbx(255, 255, 255, 255)
      check scaled[190, 96] == rgbx(255, 255, 255, 255)
      check scaled[100, 50].isGreen()

  test "center is the picture at its own size in the middle":
    # 100x100 in a 200x100 canvas: as contain, here. Decoded at the target's
    # bounds (a data URL: that road has no seam and no network), never into
    # it, and drawn into it then.
    checkContain(renderScene(oneApp(), "center", false,
      "data:image/png;base64," & encode(photo().encodeImage(PngFormat))))
    check fitsAsked.len == 0
    let folder = assetsDir / "scenes" / "tests_fit_asset"
    createDir(folder)
    writeFile(folder / "one.png", photo().encodeImage(PngFormat))
    try:
      checkContain(renderScene(oneAppAsset(), "center", false))
    finally:
      removeDir(assetsDir)

  test "a box: the picture in one rectangle of the canvas, the rest the app's to draw":
    # A .tsx app at a render scale of 2: its box of 30x40 at (60, 5) is the
    # canvas's 60x80 at (120, 10), its 50 px page the canvas's left half.
    proc around(image: Image) =
      check image[50, 50] == rgbx(255, 255, 255, 255) # the page
      check image[110, 50].isBlack()                  # between the page and the box
      check image[190, 50].isBlack()                  # past the box
      check image[150, 4].isBlack()
      check image[150, 95].isBlack()
    for device in [false, true]:
      checkpoint(if device: "decoded into the box" else: "decoded at its own size")
      # Cover: 80x80 of the photo, its middle 60 columns, every row.
      var image = renderScene(oneAppBox(), "cover", device, renderScale = 2.0)
      around(image)
      check image[121, 14].isRed()
      check image[178, 50].isGreen()
      check image[150, 86].isBlue()
      check fitsAsked == @[fitCover]
      # Offered to the download as a view of the canvas, the box's size.
      check targets == @[(60, 80, true)]
      # Contain: 60x60 in the middle of the box, the scene's black over and under it.
      image = renderScene(oneAppBox(), "contain", device, renderScale = 2.0)
      around(image)
      check image[150, 14].isBlack()
      check image[150, 25].isRed()
      check image[150, 50].isGreen()
      check image[150, 75].isBlue()
      check image[150, 86].isBlack()
      # Stretch: every row and column of the photo in the box.
      image = renderScene(oneAppBox(), "stretch", device, renderScale = 2.0)
      around(image)
      check image[121, 12].isRed()
      check image[178, 87].isBlue()

  test "a box the picture's own size is still where the picture goes":
    # 100x100 in a box of 100x100 (the right half): a host decodes it at that
    # size by itself, and it is drawn into the box all the same.
    for device in [false, true]:
      let image = renderScene(oneAppBox(), "cover", device, url = "half", renderScale = 2.0)
      check image[50, 50] == rgbx(255, 255, 255, 255)
      check image[150, 10].isRed()
      check image[150, 50].isGreen()
      check image[150, 90].isBlue()

  test "two boxes in one render are two rectangles of one canvas":
    for device in [false, true]:
      let image = renderScene(oneAppBox(TwoBoxesApp, "app.ts"), "", device)
      check image[25, 10].isRed()
      check image[25, 90].isBlue()
      check image[60, 50].isBlack()
      check image[100, 50] == rgbx(255, 255, 255, 255)
      check image[175, 10].isBlack() # contain: 50x50 in the middle of 50x100
      check image[175, 30].isRed()
      check image[175, 70].isBlue()
      check targets == @[(50, 100, true), (50, 100, true)]

  test "a file of the assets goes in a box the same way":
    let folder = assetsDir / "scenes" / "tests_fit_asset"
    createDir(folder)
    writeFile(folder / "one.png", photo().encodeImage(PngFormat))
    try:
      let image = renderScene(oneAppBox(), "contain", false, url = "asset", renderScale = 2.0)
      check image[50, 50] == rgbx(255, 255, 255, 255)
      check image[110, 50].isBlack()
      check image[150, 14].isBlack()
      check image[150, 25].isRed()
      check image[150, 75].isBlue()
      check image[150, 86].isBlack()
      let stretched = renderScene(oneAppBox(), "stretch", false, url = "asset", renderScale = 2.0)
      check stretched[121, 12].isRed()
      check stretched[178, 87].isBlue()
      check stretched[190, 50].isBlack()
    finally:
      removeDir(assetsDir)

  test "a picture that does not come leaves the app its page":
    for device in [false, true]:
      let image = renderScene(oneAppBox(), "cover", device, url = "missing", renderScale = 2.0)
      check image[50, 50] == rgbx(255, 255, 255, 255)
      check image[150, 50].isBlack()

  test "a color profile of the app's own on a boxed picture stands for the canvas":
    # The canvas is what the consumer gets, so it is the canvas that says the
    # picture was graded by hand: the frame's own fit leaves it alone.
    for device in [false, true]:
      discard renderScene(oneAppBox(), "cover", device, url = "graded", renderScale = 2.0)
      check isImageGraded(canvas)
      discard renderScene(oneAppBox(), "cover", device, renderScale = 2.0)
      check not isImageGraded(canvas)

  test "a contained picture's edge shares its pixel with the canvas":
    # Placed on a host, where a picture is scaled smoothly: the row its top
    # edge is half in is red over the scene's white, no hole in the canvas
    # and no dark line.
    let image = renderScene(oneAppEdge(), "", device = false)
    let edge = image[30, 27]
    check edge.a == 255
    check edge.r > 200
    check edge.g > 90 and edge.g < 190
    check image[30, 26] == rgbx(255, 255, 255, 255)
    check image[30, 29].isRed()
    check image[30, 71].isBlue()
    check image[30, 74] == rgbx(255, 255, 255, 255)

  test "a fit that is no placement of a picture is the consumer's affair":
    for device in [false, true]:
      checkStretch(renderScene(oneApp(), "tiled", device))

proc eitherWay(scenes: string, fit: string, url = "", renderScale = 0.0): int =
  ## How far apart a scene's two renders are, a canvas offered and none: the
  ## largest difference in any channel of any pixel.
  imageFusionEnabled = true
  renderErrors = @[]
  let offered = renderScene(scenes, fit, false, url, renderScale)
  imageFusionEnabled = false
  try:
    let unoffered = renderScene(scenes, fit, false, url, renderScale)
    doAssert offered.width == unoffered.width and offered.height == unoffered.height
    doAssert renderErrors.len == 0, renderErrors.join("\n")
    for y in 0 ..< offered.height:
      for x in 0 ..< offered.width:
        let (a, b) = (offered[x, y], unoffered[x, y])
        result = max(result, max(abs(a.r.int - b.r.int), max(abs(a.g.int - b.g.int),
          max(abs(a.b.int - b.b.int), abs(a.a.int - b.a.int)))))
  finally:
    imageFusionEnabled = true

suite "with no canvas offered (the planner off), a host places the picture in one of the canvas's size":
  setup:
    contextDownloadHook = stubDownload
    let folder = assetsDir / "scenes" / "tests_fit_asset"
    createDir(folder)
    writeFile(folder / "one.png", photo().encodeImage(PngFormat))
  teardown:
    contextDownloadHook = nil
    setUploadedInterpretedScenes(initTable[SceneId, ExportedInterpretedScene]())
    removeDir(assetsDir)

  test "the planner off offers nothing, and the app's fit still stands":
    imageFusionEnabled = false
    try:
      checkCover(renderScene(oneApp(), "cover", false))
      check intoTarget == @[false]
      checkContain(renderScene(oneApp(), "contain", false))
      checkStretch(renderScene(oneApp(), "stretch", false))
      checkCover(renderScene(oneAppAsset(), "cover", false))
      checkContain(renderScene(oneAppAsset(), "contain", false))
      # No fit of the app's: the consumer's, as ever.
      checkStretch(renderScene(oneApp(), "", false))
      checkStretch(renderScene(oneAppAsset(), "", false))
    finally:
      imageFusionEnabled = true

  test "a fetched photo and a file under each fit draw the same either way":
    for fit in ["cover", "contain", "stretch", ""]:
      check eitherWay(oneApp(), fit) == 0
      check eitherWay(oneAppAsset(), fit) == 0
    check eitherWay(oneAppAsset(), "center") == 0
    # Under an image node with a placement of its own.
    check eitherWay(graph("contain"), "cover") == 0

  test "what the app draws over its photo":
    check eitherWay(oneAppCaption(), "cover") == 0
    check eitherWay(oneAppBand(), "cover") == 0
    check eitherWay(oneAppBand(), "cover", renderScale = 2.0) == 0

  test "a picture in a box, two of them, a file, one that does not come, one graded by hand":
    for fit in ["cover", "contain", "stretch"]:
      check eitherWay(oneAppBox(), fit, renderScale = 2.0) == 0
      check eitherWay(oneAppBox(), fit, url = "asset", renderScale = 2.0) == 0
    check eitherWay(oneAppBox(), "cover", url = "half", renderScale = 2.0) == 0
    check eitherWay(oneAppBox(), "cover", url = "missing", renderScale = 2.0) == 0
    check eitherWay(oneAppBox(), "cover", url = "graded", renderScale = 2.0) == 0
    check eitherWay(oneAppBox(TwoBoxesApp, "app.ts"), "") == 0

  test "an edge that shares its pixel with the canvas is within a level":
    check eitherWay(oneAppEdge(), "") <= 1

