## `frameos.fetchImage(url, { fit })` for a picture that is not kept: the app
## places it in what it is drawn on, in the consumer's stead. A scene that is
## one app (docs/scene-apps.md) has no image node to say cover or contain; its
## app says it here, and the picture is still decoded straight into the canvas
## where a runtime does that (an ESP32). The download is answered at the test
## seam twice: as a host answers (the photo at its own size, the target left
## alone) and as a device does (decoded into the target under the fit asked).
## Both must draw the same picture. `frameos.loadAssetImage(path, { fit })`
## is the same for a file of the assets.

import std/[base64, json, os, tables, unittest]
import pixie
import ../interpreter
import ../types
import ../utils/app_images
import ../utils/image
import ../js_runtime/app_runtime

var
  asDevice = false
  fitsAsked: seq[ScaledDecodeFit]
  intoTarget: seq[bool]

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
  logger.log = proc(payload: JsonNode) = discard payload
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

proc renderScene(scenes: string, fit: string, device: bool, url = "", renderScale = 0.0): Image =
  asDevice = device
  fitsAsked = @[]
  intoTarget = @[]
  let inputs = parseInterpretedSceneInputs(scenes, SceneFiles(kind: sfResident))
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
  render(scene, context).copy()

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

  test "a fit that is no placement of a picture is the consumer's affair":
    for device in [false, true]:
      checkStretch(renderScene(oneApp(), "tiled", device))
