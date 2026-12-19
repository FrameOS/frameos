import std/[json, strutils, tables, unittest]
import pixie

import apps/data/qr/app as qr_app
import apps/render/image/app as image_app
import apps/render/text/app as text_app
import frameos/js_runtime/app_runtime
import frameos/types
import frameos/values
import frameos/ui/events
import frameos/utils/asset_colors
import frameos/utils/font # the typeface resolver the layout's text uses
import frameos/utils/http_client
import frameos/utils/image
import frameos/utils/memory
import frameos/utils/place_image
import frameos/utils/split_cells

# What a get() that paints its own picture draws with (docs/jsx-ui.md "The
# canvas of the render"): `frameos.canvas()`, and `frameos.text`,
# `frameos.splitBox`, `frameos.draw` and `frameos.clear` with a box. Each is the
# built-in app it stands for, called: the pixels are held to that app's
# where the runtime still has it (Render Text, Render Image, the QR code),
# and to the helper it shares with `frameos.picture` otherwise.

var logged: seq[string]
var fitPhotoPng: string

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

type Ui = object
  runtime: JsAppRuntime
  owner: AppRoot
  scene: FrameScene
  context: ExecutionContext

const
  W = 240
  H = 120
  Ground = "#204060"

proc newUi(source: string, id: string, sourceName = "app.ts", device = "", width = W, height = H,
    renderScale = 1.0): Ui =
  let config = FrameConfig(device: device, width: width, height: height, rotate: 0, scalingMode: "cover",
    saveAssets: %*false, assetsPath: "/tmp", renderScale: renderScale)
  result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
  result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "ui", scene: result.scene, frameConfig: config)
  result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
    sourceName = sourceName)

proc render(ui: var Ui, canvas: Image): Image =
  ## One render with `canvas` offered, the scene's background owed in it, as
  ## a scene that is one app is rendered.
  ui.context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
    hasImage: true, image: canvas, loopIndex: 0, loopKey: ".", nextSleep: -1,
    decodeTargetImage: canvas, decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "stretch",
    backgroundPending: true, backgroundColor: parseHtmlColor(Ground))
  ui.runtime.get(ui.owner, %*{}, ui.context).asImage()

proc ground(width = W, height = H): Image =
  result = newImage(width, height)
  result.fill(parseHtmlColor(Ground).rgbx)

proc same(a, b: Image): bool =
  if a.width != b.width or a.height != b.height: return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a[x, y] != b[x, y]: return false
  true

proc textApp(ui: Ui, config: text_app.AppConfig): text_app.App =
  text_app.App(nodeId: 2.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig, appConfig: config)

proc asTextApp(ui: Ui, config: text_app.AppConfig, into: Image) =
  text_app.run(ui.textApp(config), ExecutionContext(scene: ui.scene, image: into, hasImage: true))

proc defaults(text: string): text_app.AppConfig =
  ## The Text app's fields as its config.json gives them.
  text_app.AppConfig(text: text, richText: "disabled", position: "center", vAlign: "middle", padding: 10,
    fontColor: parseHtmlColor("#ffffff"), fontSize: 32, borderColor: parseHtmlColor("#000000"), borderWidth: 2,
    overflow: "fit-bounds")

suite "the canvas of the render":
  test "frameos.canvas() is the canvas, with the background it was owed":
    var ui = newUi("""
      export function get() { return frameos.canvas() }
    """, "tests/natives-canvas")
    let canvas = newImage(W, H)
    let drawn = ui.render(canvas)
    check drawn == canvas
    check same(canvas, ground())
    check ui.context.fitByApp

  test "no canvas in an event: null, and nothing thrown":
    var ui = newUi("""
      export function get() { return frameos.canvas() }
      export function onEvent() { frameos.setState('got', frameos.canvas() === null) }
    """, "tests/natives-event")
    discard ui.render(newImage(W, H))
    let context = ExecutionContext(scene: ui.scene, event: "tap", payload: %*{}, hasImage: false)
    discard ui.runtime.run(ui.owner, %*{}, context, isEvent = true)
    check ui.scene.state{"got"}.getBool()

  test "frameos.text with its options left out is the Text app with its defaults":
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        frameos.text(canvas, { text: 'Hello there' })
        return canvas
      }
    """, "tests/natives-text")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let expected = ground()
    ui.asTextApp(defaults("Hello there"), expected)
    check same(canvas, expected)
    check not same(canvas, ground())

  test "every option of frameos.text is the Text app's field":
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        frameos.text(canvas, {
          text: '^(28,#ffcc00)Big\n^(12,#00ff00)small and ^(underline)lined^(no-underline) and ^(#ff0000)red',
          richText: 'basic-caret', position: 'left', vAlign: 'bottom', offsetX: 7, offsetY: -5, padding: 6,
          fontColor: '#ffee00', fontSize: 20, borderColor: '#101010', borderWidth: 3, overflow: 'visible',
        })
        return canvas
      }
    """, "tests/natives-text-options")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let expected = ground()
    ui.asTextApp(text_app.AppConfig(
      text: "^(28,#ffcc00)Big\n^(12,#00ff00)small and ^(underline)lined^(no-underline) and ^(#ff0000)red",
      richText: "basic-caret", position: "left", vAlign: "bottom", offsetX: 7, offsetY: -5, padding: 6,
      fontColor: parseHtmlColor("#ffee00"), fontSize: 20, borderColor: parseHtmlColor("#101010"), borderWidth: 3,
      overflow: "visible"), expected)
    check same(canvas, expected)

  test "text in a box is the Text app run in that rectangle, and touches nothing outside it":
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        frameos.text(canvas, { text: 'the quick brown fox jumps over the lazy dog', box: [130, 20, 100, 70] })
        return canvas
      }
    """, "tests/natives-text-box")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let expected = ground()
    ui.asTextApp(defaults("the quick brown fox jumps over the lazy dog"), expected.view(130, 20, 100, 70))
    check same(canvas, expected)
    check same(canvas.view(0, 0, 130, H), ground(130, H))

  test "the same text is set once, and a text that changes is set again":
    var ui = newUi("""
      export function get(app) {
        const canvas = frameos.canvas()
        frameos.text(canvas, { text: 'Count ' + (app.state.n || 0) })
        return canvas
      }
    """, "tests/natives-text-again")
    let first = newImage(W, H)
    discard ui.render(first)
    let again = newImage(W, H)
    discard ui.render(again)
    check same(first, again)
    ui.scene.state["n"] = %*7
    let changed = newImage(W, H)
    discard ui.render(changed)
    let expected = ground()
    ui.asTextApp(defaults("Count 7"), expected)
    check same(changed, expected)

  test "at a render scale the sizes are the Text app's, and a box is in the app's pixels":
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        frameos.text(canvas, { text: 'Twice', fontSize: 14, box: [10, 5, 60, 30] })
        return canvas
      }
    """, "tests/natives-text-scale", sourceName = "app.tsx", renderScale = 2.0)
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let expected = ground()
    var config = defaults("Twice")
    config.fontSize = 14
    ui.asTextApp(config, expected.view(20, 10, 120, 60))
    check same(canvas, expected)
    check not same(canvas, ground())

  test "on a round panel the whole canvas keeps its text inside the circle, as the Text app does":
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        frameos.text(canvas, { text: 'Top left', position: 'left', vAlign: 'top', fontSize: 16 })
        return canvas
      }
    """, "tests/natives-text-round", device = "pimoroni.hyperpixel2r", width = 200, height = 200)
    let canvas = newImage(200, 200)
    discard ui.render(canvas)
    let expected = ground(200, 200)
    var config = defaults("Top left")
    config.position = "left"
    config.vAlign = "top"
    config.fontSize = 16
    ui.asTextApp(config, expected)
    check same(canvas, expected)
    # In from the rim: nothing in the corner the circle does not show.
    check same(canvas.view(0, 0, 20, 20), ground(20, 20))

  test "frameos.splitBox is the Split app's grid":
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        const cells = frameos.splitBox({ rows: 2, columns: 3, gap: '4 6', margin: '5 7 9 11', widthRatios: '2 1 1', heightRatios: '1 3' })
        frameos.setState('cells', cells)
        cells.forEach((box, i) => frameos.clear(canvas, { color: i % 2 ? '#ffffff' : '#ff0000', box: box }))
        frameos.setState('inner', frameos.splitBox({ columns: 2, box: cells[4] }))
        return canvas
      }
    """, "tests/natives-split")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let grid = SplitGrid(rows: 2, columns: 3, gap: "4 6", margin: "5 7 9 11", widthRatios: "2 1 1", heightRatios: "1 3")
    let cells = splitCells(W, H, grid)
    check cells.len == 6
    let expected = ground()
    var listed = newJArray()
    for i, cell in cells:
      expected.view(cell.x, cell.y, cell.w, cell.h).fill(
        parseHtmlColor(if i mod 2 == 1: "#ffffff" else: "#ff0000").rgbx)
      listed.add %*[cell.x, cell.y, cell.w, cell.h]
    check ui.scene.state["cells"] == listed
    check same(canvas, expected)
    # A grid in a box is the grid of a picture of that size, where the box is.
    let inner = splitCells(cells[4].w, cells[4].h, SplitGrid(rows: 1, columns: 2))
    check ui.scene.state["inner"] == %*[
      [cells[4].x + inner[0].x, cells[4].y + inner[0].y, inner[0].w, inner[0].h],
      [cells[4].x + inner[1].x, cells[4].y + inner[1].y, inner[1].w, inner[1].h]]

  test "a grid that is none is null, and one whose numbers are no numbers is logged":
    var ui = newUi("""
      export function get() {
        frameos.setState('none', frameos.splitBox({ rows: 0 }) === null)
        frameos.setState('bad', frameos.splitBox({ rows: 2, margin: 'wide' }) === null)
        return frameos.canvas()
      }
    """, "tests/natives-split-none")
    logged.setLen(0)
    discard ui.render(newImage(W, H))
    check ui.scene.state{"none"}.getBool()
    check ui.scene.state{"bad"}.getBool()
    check logged.join("\n").contains("frameos.splitBox failed")

  test "SVG drawn in a box is the SVG drawn in a picture of that size":
    const star = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><path d=\"M5 0 L10 10 L0 10 Z\" fill=\"#ffcc00\"/></svg>"
    var ui = newUi("""
      const star = '""" & star & """'
      export function get() {
        const canvas = frameos.canvas()
        frameos.draw(canvas, star, { box: [20, 10, 90, 60] })
        frameos.draw(canvas, <circle cx={10} cy={10} r={8} fill="#00ff00" />, { box: [150, 40, 20, 20] })
        return canvas
      }
    """, "tests/natives-draw-box", sourceName = "app.tsx")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    var alone = newUi("""
      const star = '""" & star & """'
      export function get() {
        const canvas = frameos.canvas()
        frameos.draw(canvas, star)
        return canvas
      }
    """, "tests/natives-draw-alone", sourceName = "app.tsx", width = 90, height = 60)
    let small = newImage(90, 60)
    discard alone.render(small)
    check same(canvas.view(20, 10, 90, 60), small)
    check canvas[160, 50] == rgbx(0, 255, 0, 255)
    check canvas[140, 50] == parseHtmlColor(Ground).rgbx

  test "a UI returned after painting is drawn over what was painted, and its handlers work":
    var ui = newUi("""
      let taps = 0
      export function get() {
        const canvas = frameos.canvas()
        frameos.clear(canvas, { color: '#ff0000', box: [0, 0, 120, 120] })
        frameos.text(canvas, { text: 'Under', box: [0, 0, 120, 120] })
        return (
          <div className="w-full h-full">
            <div className={`absolute left-[140px] top-[20px] w-[80px] h-[40px] ${taps ? 'bg-green-500' : 'bg-white'}`}
              onClick={() => { taps++ }} />
          </div>
        )
      }
    """, "tests/natives-ui-over", sourceName = "app.tsx")
    let canvas = newImage(W, H)
    let drawn = ui.render(canvas)
    check drawn == canvas # no second picture: the UI went into the canvas
    let expected = ground()
    expected.view(0, 0, 120, 120).fill(parseHtmlColor("#ff0000").rgbx)
    ui.asTextApp(defaults("Under"), expected.view(0, 0, 120, 120))
    check same(canvas.view(0, 0, 120, H), expected.view(0, 0, 120, H)) # the painting stands
    check canvas[180, 40] == rgbx(255, 255, 255, 255) # the button over the background
    check canvas[230, 100] == parseHtmlColor(Ground).rgbx
    check dispatchUiEvent("tests/natives-ui-over", "tap", %*{"x": 180, "y": 40, "pointerId": 0, "pointerType": "mouse"})
    let next = newImage(W, H)
    discard ui.render(next)
    check next[180, 40] == rgbx(0x22, 0xc5, 0x5e, 255)
    check same(next.view(0, 0, 120, H), expected.view(0, 0, 120, H))

  test "text and fills into a canvas of the app's own, with a box in its own pixels":
    var ui = newUi("""
      export function get() {
        const own = frameos.canvas('note', 100, 50, '#000000')
        frameos.clear(own, { color: '#0000ff', box: [50, 0, 50, 50] })
        frameos.text(own, { text: 'A', fontSize: 30, padding: 2, borderWidth: 0, box: [0, 0, 50, 50] })
        const canvas = frameos.canvas()
        frameos.placeImage(null, own, { box: [10, 10, 100, 50] })
        return canvas
      }
    """, "tests/natives-own", sourceName = "app.tsx", renderScale = 2.0)
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    # At twice the scale the 100x50 picture is placed 200x100 at (20, 20).
    check canvas[20 + 150, 20 + 50] == rgbx(0, 0, 255, 255)
    check canvas[20 + 4, 20 + 4] == rgbx(0, 0, 0, 255)
    # The letter is the Text app's at its own size in a 50x50 picture, not
    # twice it: the canvas is in its own pixels.
    let note = newImage(100, 50)
    note.fill(rgbx(0, 0, 0, 255))
    note.view(50, 0, 50, 50).fill(rgbx(0, 0, 255, 255))
    var config = defaults("A")
    config.fontSize = 30
    config.padding = 2
    config.borderWidth = 0
    text_app.run(text_app.App(nodeId: 2.NodeId, frameConfig: ui.owner.frameConfig, appConfig: config),
      ExecutionContext(image: note.view(0, 0, 50, 50), hasImage: true))
    var own: Image
    for id, image in ui.runtime.images:
      if image.width == 100 and image.height == 50: own = image
    check not own.isNil and same(own, note)

  test "a picture placed in the canvas is fitted where it is placed, and nothing else is":
    setFrameColorSettings(FrameColorSettings(autoFit: "on"))
    setAssetColorsPanelPalette(@[(0, 0, 0), (255, 255, 255)])
    defer:
      setFrameColorSettings(parseFrameColorSettings(nil))
      setAssetColorsPanelPalette(@[])
    # A picture of greys between 80 and 160: the fit stretches it to the
    # panel's range. The fill beside it, a grey too, is left alone.
    const source = """
      let photo = null
      export function get() {
        photo = photo || frameos.canvas('photo', 64, 64, '#505050')
        if (photo.fresh) frameos.clear(photo, { color: '#a0a0a0', box: [0, 0, 32, 64] })
        const canvas = frameos.canvas()
        frameos.clear(canvas, { color: '#808080', box: [0, 0, 120, 120] })
        frameos.placeImage(null, photo, { box: [120, 0, 120, 120] })
        return canvas
      }
    """
    var ui = newUi(source, "tests/natives-fit")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    check canvas[60, 60] == rgbx(0x80, 0x80, 0x80, 255) # the fill: as drawn
    check canvas[150, 60].r > 0xa0 # the picture's light half: lighter
    check canvas[210, 60].r < 0x50 # its dark half: darker

  test "a picture as large as the canvas is that large where a decode of its size is held smaller":
    # An 8 MB board beside its canvas: memory for two pictures of the canvas,
    # where a decode's budget is a third of it. Held to that, the picture
    # came out smaller and placing it was a stretch of every pixel (1.4 s of
    # a render on a reTerminal E1002). A picture nothing is decoded into may
    # be as large as the block there is, and no larger: the New image app's
    # rule, called. (A canvas over the 65,536 pixels no budget goes under.)
    const (wide, high) = (400, 300)
    availableRenderBytesOverride = wide * high * 4 * 2
    refreshDecodeBudget()
    defer:
      availableRenderBytesOverride = 0
      refreshDecodeBudget()
    var ui = newUi("""
      export function get() {
        const whole = frameos.picture()
        const big = frameos.picture({ width: 4000, height: 3000, color: '#ffffff' })
        frameos.setState('whole', [whole.width, whole.height])
        frameos.setState('big', [big.width, big.height])
        return whole
      }
    """, "tests/natives-short", width = wide, height = high)
    discard ui.render(newImage(wide, high))
    check ui.scene.state["whole"] == %*[wide, high]
    check boundedRequestedDimensions(wide, high).width < wide # what a decode of the canvas's size is held to here
    let big = ui.scene.state["big"]
    check big[0].getInt() < 4000 and big[0].getInt() * big[1].getInt() <= wide * high * 2
    check big[0].getInt() * big[1].getInt() > wide * high
    let made = filledImage(4000, 3000, parseHtmlColor("#ffffff"), 1.0)
    check big == %*[made.width, made.height]

  test "a photo fetched into a box under center is fitted where it landed, as the image node fitted it":
    # The fit over the photo's own rectangle: over its whole box, the ground
    # around it would be in the histogram and the photo fitted otherwise (on
    # a palette panel a graph and its app then differed).
    setFrameColorSettings(FrameColorSettings(autoFit: "on"))
    setAssetColorsPanelPalette(@[(0, 0, 0), (255, 255, 255)])
    let photo = newImage(40, 40)
    photo.fill(rgbx(0x60, 0x60, 0x60, 255))
    for y in 0 ..< 20:
      for x in 0 ..< 40: photo[x, y] = rgbx(0x90, 0x90, 0x90, 255)
    # No request leaves the test: the web is the photo (http_client.httpRequestSeam).
    fitPhotoPng = encodeImage(photo, PngFormat)
    httpRequestSeam = proc(url: string): tuple[code: int, body: string] {.nimcall, gcsafe.} =
      {.cast(gcsafe).}: (200, fitPhotoPng)
    defer:
      httpRequestSeam = nil
      setFrameColorSettings(parseFrameColorSettings(nil))
      setAssetColorsPanelPalette(@[])
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        frameos.clear(canvas, '#ffffff')
        frameos.fetchImage('https://files.test/photo.png', { fit: 'center', box: [100, 10, 100, 100] })
        return canvas
      }
    """, "tests/natives-fit-center")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let expected = newImage(W, H)
    expected.fill(rgbx(255, 255, 255, 255))
    image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
      appConfig: image_app.AppConfig(image: photo, placement: "center", blendMode: "normal")),
      ExecutionContext(scene: ui.scene, image: expected.view(100, 10, 100, 100), hasImage: true))
    check same(canvas, expected)
    check canvas[150, 40].r > 0x90 and canvas[150, 70].r < 0x60 # and fitted it was

  test "frameos.picture is the New image app's picture, and placeImage with a placement is Render Image":
    # A picture the size the app asks for, in a color at an opacity, placed
    # in the canvas at a corner with offsets and under a blend mode: the two
    # built-in apps, called.
    for (placement, blend, dx, dy) in [("bottom-right", "normal", -6, -4), ("top-center", "multiply", 0, 3),
        ("center", "overwrite", 0, 0), ("cover", "screen", 5, 0), ("contain", "normal", 0, 0),
        ("stretch", "difference", 0, 0), ("tiled", "normal", 7, 9), ("center-left", "mask", 0, 0)]:
      var ui = newUi("""
        export function get(app) {
          const c = app.config
          const p = frameos.picture({ width: 60, height: 40, color: '#c08040', opacity: 0.75 })
          frameos.clear(p, { color: '#3060ff', box: [10, 10, 20, 20] })
          return frameos.placeImage(null, p, { fit: c.placement, offsetX: c.dx, offsetY: c.dy, blend: c.blend })
        }
      """, "tests/natives-place")
      let canvas = newImage(W, H)
      ui.context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
        hasImage: true, image: canvas, loopIndex: 0, loopKey: ".", nextSleep: -1,
        decodeTargetImage: canvas, decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "stretch",
        backgroundPending: true, backgroundColor: parseHtmlColor(Ground))
      let answer = ui.runtime.get(ui.owner, %*{"placement": placement, "blend": blend, "dx": dx, "dy": dy},
        ui.context).asImage()
      check answer == canvas
      let made = filledImage(60, 40, parseHtmlColor("#c08040"), 0.75)
      made.view(10, 10, 20, 20).fill(parseHtmlColor("#3060ff").rgbx)
      let expected = ground()
      image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
        appConfig: image_app.AppConfig(image: made, placement: placement, offsetX: dx, offsetY: dy,
        blendMode: blend)), ExecutionContext(scene: ui.scene, image: expected, hasImage: true))
      checkpoint placement & " " & blend
      check same(canvas, expected)

  test "the blend modes by name are the Render Image app's":
    # Written out: the app and frameos.placeImage both ask blendOf, so the
    # comparisons above would not see a name that went to another mode.
    for (name, mode) in [("normal", NormalBlend), ("overwrite", OverwriteBlend), ("darken", DarkenBlend),
        ("multiply", MultiplyBlend), ("color-burn", ColorBurnBlend), ("lighten", LightenBlend),
        ("screen", ScreenBlend), ("color-dodge", ColorDodgeBlend), ("overlay", OverlayBlend),
        ("soft-light", SoftLightBlend), ("hard-light", HardLightBlend), ("difference", DifferenceBlend),
        ("exclusion", ExclusionBlend), ("hue", HueBlend), ("saturation", SaturationBlend), ("color", ColorBlend),
        ("luminosity", LuminosityBlend), ("mask", MaskBlend), ("inverse-mask", SubtractMaskBlend),
        ("exclude-mask", ExcludeMaskBlend)]:
      checkpoint name
      check blendOf(name) == mode
    for name in ["", "nope", "mas", "masks", "color-", "exclude-mask ", "Normal", "hue\0saturation"]:
      checkpoint name
      check blendOf(name) == NormalBlend

  test "a picture placed into a picture, and a picture without a size or a color":
    var ui = newUi("""
      export function get() {
        const whole = frameos.picture()
        frameos.setState('whole', [whole.width, whole.height])
        const p = frameos.picture({ width: 100, height: 80, color: '#102030' })
        const dot = frameos.picture({ width: 30, height: 30, color: '#ffffff' })
        frameos.setState('same', frameos.placeImage(p, dot, { fit: 'bottom-right', offsetX: -5 }) === p)
        frameos.setState('gone', frameos.placeImage(p, { id: 99999 }, { fit: 'center' }))
        return frameos.placeImage(null, p, { fit: 'top-left', box: [20, 10, 200, 100] })
      }
    """, "tests/natives-into")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    check ui.scene.state["whole"] == %*[W, H]
    check ui.scene.state["same"].getBool()
    check ui.scene.state["gone"].kind == JNull
    let p = newImage(100, 80)
    p.fill(parseHtmlColor("#102030").rgbx)
    let dot = newImage(30, 30)
    dot.fill(rgbx(255, 255, 255, 255))
    image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
      appConfig: image_app.AppConfig(image: dot, placement: "bottom-right", offsetX: -5, blendMode: "normal")),
      ExecutionContext(scene: ui.scene, image: p, hasImage: true))
    let expected = ground()
    image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
      appConfig: image_app.AppConfig(image: p, placement: "top-left", blendMode: "normal")),
      ExecutionContext(scene: ui.scene, image: expected.view(20, 10, 200, 100), hasImage: true))
    check same(canvas, expected)

  test "a part placed pixelated is blocks of its pixels, and smooth without":
    # A classic skin's sprites enlarged three times onto the panel (the
    # Mixtape sample): each pixel of the box is the one under its centre.
    var ui = newUi("""
      export function get() {
        const p = frameos.picture({ width: 4, height: 2, color: '#000000' })
        frameos.clear(p, { color: '#ff0000', box: [1, 0, 1, 1] })
        frameos.clear(p, { color: '#00ff00', box: [2, 1, 2, 1] })
        frameos.placeImage(null, p, { part: [0, 0, 4, 2], box: [0, 0, 12, 6], pixelated: true, autoFit: false })
        return frameos.placeImage(null, p, { part: [0, 0, 4, 2], box: [0, 10, 12, 6], autoFit: false })
      }
    """, "tests/natives-pixelated")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let red = rgbx(255, 0, 0, 255)
    let green = rgbx(0, 255, 0, 255)
    let black = rgbx(0, 0, 0, 255)
    for y in 0 ..< 6:
      for x in 0 ..< 12:
        let want = if y < 3: (if x div 3 == 1: red else: black) else: (if x >= 6: green else: black)
        check canvas[x, y] == want
    # Without it the same part is the bilinear stretch: colors between.
    var mixed = false
    for x in 0 ..< 12:
      let c = canvas[x, 11]
      if c != red and c != black and c != green: mixed = true
    check mixed

  test "frameos.text with the options alone is the Text app's value: a picture cropped to its letters":
    var ui = newUi("""
      export function get() {
        const word = frameos.text({ text: 'Crop', fontSize: 28, borderWidth: 3, offsetX: 2, box: [0, 0, 120, 60] })
        frameos.setState('size', [word.width, word.height])
        return frameos.placeImage(null, word, { fit: 'center' })
      }
    """, "tests/natives-text-picture")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    var config = defaults("Crop")
    config.fontSize = 28
    config.borderWidth = 3
    config.offsetX = 2
    let word = text_app.get(ui.textApp(config), ExecutionContext(scene: ui.scene,
      image: newImage(120, 60), hasImage: true))
    check ui.scene.state["size"] == %*[word.width, word.height]
    check word.width < 120 and word.height < 60
    let expected = ground()
    image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
      appConfig: image_app.AppConfig(image: word, placement: "center", blendMode: "normal")),
      ExecutionContext(scene: ui.scene, image: expected, hasImage: true))
    check same(canvas, expected)

  test "a picture of a picture, turned and made clearer, and a fade in place":
    var ui = newUi("""
      export function get() {
        const p = frameos.picture({ width: 50, height: 20, color: '#ff0000' })
        frameos.clear(p, { color: '#00ff00', box: [0, 0, 10, 20] })
        const turned = frameos.copyImage(p, { rotate: 90 })
        const faint = frameos.copyImage(p, { opacity: 0.5 })
        frameos.setState('sizes', [turned.width, turned.height, faint.width, faint.height, p.width])
        const canvas = frameos.canvas()
        frameos.placeImage(null, turned, { fit: 'top-left' })
        frameos.placeImage(null, faint, { fit: 'top-right' })
        frameos.fade(canvas, { opacity: 0.25, box: [0, 60, 240, 60] })
        return canvas
      }
    """, "tests/natives-turned")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    check ui.scene.state["sizes"] == %*[20, 50, 50, 20, 50]
    let p = newImage(50, 20)
    p.fill(rgbx(255, 0, 0, 255))
    p.view(0, 0, 10, 20).fill(rgbx(0, 255, 0, 255))
    let turned = rotatedImage(p, 90)
    let faint = p.copy()
    faint.applyOpacity(0.5)
    let expected = ground()
    for (picture, placement) in [(turned, "top-left"), (faint, "top-right")]:
      image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
        appConfig: image_app.AppConfig(image: picture, placement: placement, blendMode: "normal")),
        ExecutionContext(scene: ui.scene, image: expected, hasImage: true))
    expected.view(0, 60, 240, 60).applyOpacity(0.25)
    check same(canvas, expected)
    # The picture copied is as it was.
    check p[25, 10] == rgbx(255, 0, 0, 255)

  test "frameos.qrImage is the QR Code app's picture, by the module and by the side":
    for (unit, option, size) in [("pixels per dot", "module", 3.0), ("pixels total", "size", 77.9)]:
      var ui = newUi("""
        export function get(app) {
          const c = app.config
          const p = frameos.qrImage('https://frameos.net/qr', { [c.option]: c.size, padding: 2, color: '#26415a',
            background: '#0b7c93', finderRadius: 100, moduleRadius: 60, moduleGap: 20 })
          frameos.setState('made', [p.width, p.height])
          return frameos.placeImage(null, p, { fit: 'top-left' })
        }
      """, "tests/natives-qr")
      let canvas = newImage(W, H)
      ui.context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
        hasImage: true, image: canvas, loopIndex: 0, loopKey: ".", nextSleep: -1,
        decodeTargetImage: canvas, decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "stretch",
        backgroundPending: true, backgroundColor: parseHtmlColor(Ground))
      check ui.runtime.get(ui.owner, %*{"option": option, "size": size}, ui.context).asImage() == canvas
      let made = qr_app.get(qr_app.App(nodeId: 2.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
        appConfig: qr_app.AppConfig(codeType: "Custom", code: "https://frameos.net/qr", size: size, sizeUnit: unit,
        alRad: 100, moRad: 60, moSep: 20, padding: 2, qrCodeColor: parseHtmlColor("#26415a"),
        backgroundColor: parseHtmlColor("#0b7c93"))), ExecutionContext(scene: ui.scene))
      check ui.scene.state["made"] == %*[made.width, made.height]
      let expected = ground()
      image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
        appConfig: image_app.AppConfig(image: made, placement: "top-left", blendMode: "normal")),
        ExecutionContext(scene: ui.scene, image: expected, hasImage: true))
      checkpoint unit
      check same(canvas, expected)

  test "frameos.qrImage with a text alone: four pixels a module, one of quiet zone, black on white, square":
    var ui = newUi("""
      export function get() {
        return frameos.placeImage(null, frameos.qrImage('FRAMEOS'), { fit: 'center' })
      }
    """, "tests/natives-qr-plain")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    let made = qr_app.get(qr_app.App(nodeId: 2.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
      appConfig: qr_app.AppConfig(codeType: "Custom", code: "FRAMEOS", size: 4, sizeUnit: "pixels per dot",
      padding: 1, qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))),
      ExecutionContext(scene: ui.scene))
    check (made.width, made.height) == (92, 92) # 21 modules and two of quiet zone
    let expected = ground()
    image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: ui.owner.frameConfig,
      appConfig: image_app.AppConfig(image: made, placement: "center", blendMode: "normal")),
      ExecutionContext(scene: ui.scene, image: expected, hasImage: true))
    check same(canvas, expected)

  test "a code kept is there at the next render, one not kept is that render's":
    var ui = newUi("""
      let kept = null
      let plain = null
      export function get() {
        frameos.setState('held', [kept ? frameos.hasImage(kept) : null, plain ? frameos.hasImage(plain) : null])
        if (!kept) kept = frameos.qrImage('FRAMEOS', { keep: true })
        if (!plain) plain = frameos.qrImage('FRAMEOS')
        return frameos.placeImage(null, kept, { fit: 'center' })
      }
    """, "tests/natives-qr-kept")
    let first = newImage(W, H)
    discard ui.render(first)
    check ui.scene.state["held"] == %*[nil, nil]
    let second = newImage(W, H)
    discard ui.render(second)
    check ui.scene.state["held"] == %*[true, false]
    check same(first, second)
    check first[W div 2, H div 2 - 40] != ground()[0, 0] # the code's quiet zone, over the ground

  test "the frame's own address is a code the app gets as a picture, never as text":
    var ui = newUi("""
      export function get() {
        const control = frameos.qrImage(null, { link: 'control', module: 2 })
        const picture = frameos.qrImage('not this text', { link: 'image', module: 2 })
        frameos.setState('answers', JSON.stringify([control, picture]))
        frameos.placeImage(null, control, { fit: 'top-left' })
        return frameos.placeImage(null, picture, { fit: 'top-right' })
      }
    """, "tests/natives-qr-link")
    let config = ui.owner.frameConfig
    config.frameHost = "frame.test"
    config.framePort = 8787
    config.frameAccess = "private"
    config.frameAccessKey = "a-key-of-the-frame"
    config.httpsProxy = HttpsProxyConfig()
    let canvas = newImage(W, H)
    logged.setLen(0)
    discard ui.render(canvas)
    let expected = ground()
    for (kind, placement) in [("Frame Control URL", "top-left"), ("Frame Image URL", "top-right")]:
      let made = qr_app.get(qr_app.App(nodeId: 2.NodeId, scene: ui.scene, frameConfig: config,
        appConfig: qr_app.AppConfig(codeType: kind, code: "not this text", size: 2, sizeUnit: "pixels per dot",
        padding: 1, qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff"))),
        ExecutionContext(scene: ui.scene))
      image_app.run(image_app.App(nodeId: 3.NodeId, scene: ui.scene, frameConfig: config,
        appConfig: image_app.AppConfig(image: made, placement: placement, blendMode: "normal")),
        ExecutionContext(scene: ui.scene, image: expected, hasImage: true))
    check same(canvas, expected)
    # The two codes are not one code, and neither is the text's.
    check not same(canvas.view(0, 0, 60, 60).copy(), canvas.view(W - 60, 0, 60, 60).copy())
    # What the app holds is a picture's id and size: no address and no key,
    # there or in the log.
    let answers = ui.scene.state["answers"].getStr()
    check answers.startsWith("[{")
    for secret in ["a-key-of-the-frame", "frame.test", "8787", "k="]:
      check secret notin answers
      for line in logged: check secret notin line

  test "a text too long for a code is null, and said in the log":
    var ui = newUi("""
      export function get() {
        frameos.setState('made', frameos.qrImage('frameos '.repeat(400)) === null)
        return frameos.canvas()
      }
    """, "tests/natives-qr-long")
    logged.setLen(0)
    discard ui.render(newImage(W, H))
    check ui.scene.state["made"].getBool()
    var said = 0
    for line in logged:
      if "frameos.qrImage failed: Too much text for a QR code: 3200 characters" in line: inc said
    check said == 1

  test "frameos.fetchStream: a body read as lines, and again after a rewind":
    jsHttpRequestHook = proc(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
      if url.endsWith("/feed"): (200, "one\ntwo\nthree\n") else: (404, "gone")
    defer: jsHttpRequestHook = nil
    var ui = newUi("""
      let stream = null
      const lines = () => {
        const reader = frameos.openLines(stream)
        const out = []
        for (let line = frameos.nextLine(reader); line !== null; line = frameos.nextLine(reader)) out.push(line)
        return out
      }
      export function get() {
        stream = stream || frameos.fetchStream('https://files.test/feed')
        frameos.streamRewind(stream)
        frameos.setState('lines', lines())
        frameos.setState('gone', frameos.fetchStream('https://files.test/gone'))
        return frameos.canvas()
      }
    """, "tests/natives-stream")
    logged.setLen(0)
    discard ui.render(newImage(W, H))
    check ui.scene.state["lines"] == %*["one", "two", "three"]
    check ui.scene.state["gone"].kind == JNull
    check logged.join("\n").contains("fetchStream failed")
    ui.scene.state["lines"] = %*[]
    discard ui.render(newImage(W, H))
    check ui.scene.state["lines"] == %*["one", "two", "three"]
