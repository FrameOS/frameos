import std/[json, strutils, unittest]
import pixie
import pixie/fileformats/svg

import frameos/js_runtime/app_runtime
import frameos/panel_shape
import frameos/types
import frameos/values
import frameos/ui/keyboard

# Glass with its corners rounded off (panel_shape.nim, docs/scene-guide.md
# "Rounded corners"): the ESP-Mosaico's 480x480 AMOLED, the CrowPanel 2.01"
# watch. A scene hears how round they are (`app.frame.cornerRadius`,
# `context.cornerRadius`), and what the frame draws by itself keeps clear of
# them: a list's scroll bar, the keyboard's last row, the Text app's text.

const Mosaico = "amoled.co5300_480x480"
const Watch = "lcd.gc9309_240x296"

type Ui = object
  runtime: JsAppRuntime
  owner: AppRoot
  scene: FrameScene

proc newUi(source: string, id: string, device: string, width = 480, height = 480, renderScale = 1.0,
    sourceName = "app.tsx"): Ui =
  let config = FrameConfig(width: width, height: height, rotate: 0, scalingMode: "cover",
    saveAssets: %*false, assetsPath: "/tmp", renderScale: renderScale, device: device)
  result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{},
    logger: Logger(frameConfig: config, enabled: false, log: proc(payload: JsonNode) = discard))
  result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "ui", scene: result.scene, frameConfig: config)
  result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
    sourceName = sourceName)

proc render(ui: Ui, canvas: Image): Value =
  let context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
    hasImage: not canvas.isNil, image: canvas, loopIndex: 0, loopKey: ".", nextSleep: -1)
  ui.runtime.get(ui.owner, %*{}, context)

const told = """
export function get(app, context) {
  frameos.setState('seen', { frame: app.frame.cornerRadius, context: context.cornerRadius })
  return <div className="bg-black" />
}
"""

proc seen(ui: Ui, canvas: Image): (int, int) =
  discard ui.render(canvas)
  let seen = ui.scene.state["seen"]
  (seen["frame"].getInt(), seen["context"].getInt())

suite "glass with rounded corners":
  test "how far in the glass starts on a row, and how far in a box at a corner keeps":
    check cornerCut(76, 0) == 76
    check cornerCut(76, 76) == 0
    check cornerCut(76, 200) == 0
    # Never further in on a row further down.
    var last = cornerCut(76, 0)
    for dy in 1 .. 76:
      check cornerCut(76, dy) <= last
      last = cornerCut(76, dy)
    # A box `inset` in from both edges has its corner inside the arc, by a few
    # pixels: four rows further out it would still be on the glass.
    let inset = cornerInset(76)
    check inset == 27
    check cornerCut(76, inset - 4) <= inset - 4
    check cornerCut(76, inset - 8) > inset - 8
    check cornerInset(66) == 24
    check cornerInset(0) == 0

  test "which glass has them, a round panel's is its circle, a board says its own":
    check panelCorners(Mosaico) == 76
    check panelCorners(Watch) == 66
    check panelCorners("framebuffer") == 0
    # By the name a board reports its panel by, as a cloud's render knows it.
    check panelNameCorners("AMOLED_CO5300_480x480") == 76
    check panelNameCorners("LCD_GC9309_240x296") == 66
    check panelNameCorners("AMOLED_CO5300_410x502") == 114
    check panelCorners("amoled.co5300_410x502") == 114
    check glassCorners("amoled.co5300_410x502", 410, 502) == 114
    check panelNameCorners("AMOLED_CO5300_466x466") == 0
    check glassCorners(Mosaico, 480, 480) == 76
    # A round panel is `round`, its own way: no corners.
    check glassCorners("pimoroni.hyperpixel2r", 480, 480) == 0
    check glassCorners("amoled.co5300_466x466", 466, 466) == 0
    check glassCorners("waveshare.EPD_7in3e", 800, 480) == 0
    boardPanelCorners = 40
    check glassCorners("embedded", 320, 240) == 40
    boardPanelCorners = 0
    check glassCorners("embedded", 320, 240) == 0

  test "an app hears the corners on the panel's whole canvas, none in a room of its own":
    let ui = newUi(told, "tests/corners-told", Mosaico)
    check ui.seen(newImage(480, 480)) == (76, 76)
    # A split's cell, a window: a room of its own, whose corners are square.
    check ui.seen(newImage(200, 200)) == (76, 0)

  test "a room of the canvas that reaches a corner of the glass hears them, one that reaches none does not":
    # A scene under a layout's bar, a window in a corner: views of the frame's
    # canvas (interpreter.drawIntoHole), whose corner the glass cuts as it
    # cuts the panel's. Before, a hole heard none, and a reader under the
    # Pocket reader layout's bar ran its last row into the glass's lower
    # corners on the watch (2026-12-21).
    let ui = newUi(told, "tests/corners-room", Mosaico)
    let canvas = newImage(480, 480)
    check ui.seen(canvas.view(0, 60, 480, 420)) == (76, 76)
    check ui.seen(canvas.view(0, 0, 480, 400)) == (76, 76)
    check ui.seen(canvas.view(300, 300, 180, 180)) == (76, 76)
    # Never more than half the room's shorter side.
    check ui.seen(canvas.view(0, 0, 120, 100)) == (76, 50)
    # Between two bars, or a window in the middle: no corner of the glass.
    check ui.seen(canvas.view(0, 60, 480, 360)) == (76, 0)
    check ui.seen(canvas.view(100, 100, 200, 200)) == (76, 0)
    check ui.seen(canvas.view(0, 100, 200, 200)) == (76, 0)
    # A view of a view is placed on the canvas all the same: a hole under the
    # bar of a layout drawn in a room of its own reaches the glass's bottom,
    # one over the frame's keyboard (docked under the layout) does not.
    check ui.seen(canvas.view(0, 60, 480, 420).view(0, 20, 480, 400)) == (76, 76)
    check ui.seen(canvas.view(0, 0, 480, 400).view(0, 60, 480, 340)) == (76, 0)
    # A picture of the canvas's size that is no view: the canvas, as before.
    check ui.seen(newImage(480, 480)) == (76, 76)
    check roomCorners(Mosaico, 480, 480, 0, 60, 480, 420) == 76
    check roomCorners(Mosaico, 480, 480, 0, 60, 480, 360) == 0
    check roomCorners("framebuffer", 480, 480, 0, 60, 480, 420) == 0
    check roomCorners("pimoroni.hyperpixel2r", 480, 480, 0, 60, 480, 420) == 0

  test "at render scale 2 in the app's own pixels, and none on a round panel":
    check newUi(told, "tests/corners-scaled", Mosaico, renderScale = 2.0).seen(newImage(480, 480)) == (38, 38)
    check newUi(told, "tests/corners-watch", Watch, 240, 296).seen(newImage(240, 296)) == (66, 66)
    check newUi(told, "tests/corners-round", "pimoroni.hyperpixel2r").seen(newImage(480, 480)) == (0, 0)
    check newUi(told, "tests/corners-square", "framebuffer").seen(newImage(480, 480)) == (0, 0)

  test "a list's scroll bar runs between the corners":
    const list = """
export function get(app, context) {
  const rows = []
  for (let i = 0; i < 60; i++) rows.push(<div className="h-[40px]">Row {i}</div>)
  return <div className="w-full h-full overflow-y-auto bg-black text-white">{rows}</div>
}
"""
    proc barRows(device: string): (int, int) =
      ## The first and last rows of the column the bar is drawn in that are
      ## not the background.
      let image = newUi(list, "tests/corners-bar-" & device, device).render(newImage(480, 480)).asImage()
      result = (-1, -1)
      for y in 0 ..< 480:
        if image[476, y] != rgbx(0, 0, 0, 255):
          if result[0] < 0: result[0] = y
          result[1] = y
    let square = barRows("framebuffer")
    let rounded = barRows(Mosaico)
    check square[0] >= 0 and square[0] < 4
    # Where the glass reaches the bar's right edge, two pixels in: 59 rows down.
    check rounded[0] >= 59
    check rounded[1] > rounded[0]

  test "the keyboard's last row is as wide as the glass is there":
    proc rowWidths(corners: int): seq[int] =
      let (top, tall) = keyboardBox(480, 480)
      let tree = keyboardTree(480, tall, kpLetters, 0, false, top = top, canvasHeight = 480, corners = corners)
      for row in tree.children:
        let classes = row.attr("class")
        let at = classes.find(" w-[")
        if at >= 0:
          result.add parseInt(classes[at + 4 ..< classes.find("px]", at)])
    let square = rowWidths(0)
    let rounded = rowWidths(76)
    check square.len == 4 and rounded.len == 4
    # The rows the corners do not reach are as they were.
    check rounded[0 .. 2] == square[0 .. 2]
    check rounded[3] < square[3]
    # Its ends clear the arc at the row's lower edge, the keyboard's padding
    # (5 px at this size) up from the glass's.
    check (480 - rounded[3]) div 2 >= cornerCut(76, 5)
