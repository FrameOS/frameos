import std/[json, strutils, tables, unittest]
import pixie

import apps/render/text/app as text_app
import frameos/js_runtime/app_runtime
import frameos/types
import frameos/values
import frameos/ui/events
import frameos/utils/asset_colors
import frameos/utils/font # the typeface resolver the layout's text uses
import frameos/utils/http_client
import frameos/utils/split_cells

# What a get() that paints its own picture draws with (docs/jsx-ui.md "The
# canvas of the render"): `frameos.canvas()`, and `frameos.text`,
# `frameos.split`, `frameos.draw` and `frameos.clear` with a box. Each is the
# built-in app it stands for, called: the pixels are held to that app's.

var logged: seq[string]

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

  test "frameos.split is the Split app's grid":
    var ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        const cells = frameos.split({ rows: 2, columns: 3, gap: '4 6', margin: '5 7 9 11', widthRatios: '2 1 1', heightRatios: '1 3' })
        frameos.setState('cells', cells)
        cells.forEach((box, i) => frameos.clear(canvas, i % 2 ? '#ffffff' : '#ff0000', box))
        frameos.setState('inner', frameos.split({ columns: 2, box: cells[4] }))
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
        frameos.setState('none', frameos.split({ rows: 0 }) === null)
        frameos.setState('bad', frameos.split({ rows: 2, margin: 'wide' }) === null)
        return frameos.canvas()
      }
    """, "tests/natives-split-none")
    logged.setLen(0)
    discard ui.render(newImage(W, H))
    check ui.scene.state{"none"}.getBool()
    check ui.scene.state{"bad"}.getBool()
    check logged.join("\n").contains("frameos.split failed")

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
        frameos.clear(canvas, '#ff0000', [0, 0, 120, 120])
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
        frameos.clear(own, '#0000ff', [50, 0, 50, 50])
        frameos.text(own, { text: 'A', fontSize: 30, padding: 2, borderWidth: 0, box: [0, 0, 50, 50] })
        const canvas = frameos.canvas()
        frameos.placeImage(own, { box: [10, 10, 100, 50] })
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
        if (photo.fresh) frameos.clear(photo, '#a0a0a0', [0, 0, 32, 64])
        const canvas = frameos.canvas()
        frameos.clear(canvas, '#808080', [0, 0, 120, 120])
        frameos.placeImage(photo, { box: [120, 0, 120, 120] })
        return canvas
      }
    """
    var ui = newUi(source, "tests/natives-fit")
    let canvas = newImage(W, H)
    discard ui.render(canvas)
    check canvas[60, 60] == rgbx(0x80, 0x80, 0x80, 255) # the fill: as drawn
    check canvas[150, 60].r > 0xa0 # the picture's light half: lighter
    check canvas[210, 60].r < 0x50 # its dark half: darker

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
